import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { Cable, Laptop, ListMusic, Radio, SlidersHorizontal, Wifi, WifiOff } from 'lucide-react';
import { LanCompanion } from '../components/LanCompanion';
import { LanPairingDialog, type LanPairingAction } from '../components/LanPairingDialog';
import type { MonoLinkAdapter, MonoLinkState, StudioDiscoveryAdapter } from './contract';
import { MonoLinkConnect } from './MonoLinkConnect';
import { MonoLinkRiff } from './MonoLinkRiff';
import './monolink.css';

const unavailable: MonoLinkState = {
  pairing: { role: 'guest', phase: 'unavailable' },
  companion: { status: 'unavailable' },
};
const noSubscription = () => () => {};
const noState = () => unavailable;
const noDiscovery = () => undefined;

export function MonoLink({ adapter, wordmarkUrl, nearbyQa }: {
  adapter?: MonoLinkAdapter; wordmarkUrl?: string; nearbyQa?: StudioDiscoveryAdapter;
}) {
  const subscribe = useCallback((listener: () => void) => adapter ? adapter.subscribe(listener) : noSubscription(),
    [adapter]);
  const getState = useCallback(() => adapter ? adapter.getState() : unavailable, [adapter]);
  const state = useSyncExternalStore(subscribe, getState, noState);
  const discovery = adapter?.discovery ?? (nearbyQa?.listingOnly ? nearbyQa : undefined);
  const discoveryState = useSyncExternalStore(
    useCallback(listener => discovery ? discovery.subscribe(listener) : noSubscription(), [discovery]),
    useCallback(() => discovery?.getState(), [discovery]), noDiscovery,
  );
  const [showConnect, setShowConnect] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [mode, setMode] = useState<'controls' | 'session'>('controls');
  const capable = !!adapter && state.pairing.phase !== 'unavailable';
  const canBrowse = !!discovery && (capable || discovery.listingOnly === true);
  useEffect(() => { if (!capable) setDialogOpen(false); }, [capable]);
  const connected = capable && state.pairing.phase === 'connected' && state.companion.status === 'paired';
  const pairing = state.pairing.phase === 'connecting' || state.pairing.phase === 'waiting-approval';
  useEffect(() => { if (connected || !canBrowse) setShowConnect(false); }, [connected, canBrowse]);
  const discoveryBusy = discoveryState?.phase === 'confirm' || discoveryState?.phase === 'waiting' ||
    discoveryState?.phase === 'reconnecting';
  const actionRequired = state.pairing.phase === 'error' || state.companion.status === 'error';
  const status = connected ? 'Connected to Windows' : !capable ? 'Pairing unavailable'
    : pairing ? 'Pairing' : actionRequired ? 'Needs attention' : state.pairing.phase === 'connected'
      ? 'Waiting for session' : 'Not connected';

  async function pairingAction(action: LanPairingAction) {
    if (!adapter || action.kind === 'start' || action.kind === 'decide' || action.kind === 'stop') return 'failed';
    return adapter.pairingAction(action.kind === 'join' ? action : { kind: action.kind });
  }

  return <div className="monolink-shell">
    <header className="monolink-header">
      <div className="monolink-identity">
        {!wordmarkUrl && <span className="monolink-glyph" aria-hidden="true"><Cable size={25} /></span>}
        <div>
          <span className="monolink-eyebrow">MONOLITH / STUDIO REMOTE</span>
          {wordmarkUrl ? <h1 className="monolink-wordmark">
            <img src={wordmarkUrl} alt="MONOLINK" decoding="async" />
          </h1> : <h1>MONOLINK</h1>}
        </div>
      </div>
      <span className={`monolink-status${connected ? ' monolink-status-live' : ''}`} role="status">
        {connected ? <Wifi size={16} aria-hidden="true" /> : <WifiOff size={16} aria-hidden="true" />}
        {status}
      </span>
      {connected && <button type="button" className="monolink-connection" onClick={() => setDialogOpen(true)}>
        Connection settings
      </button>}
    </header>

    <main className="monolink-main">
      {connected && adapter ? <>
        <nav className="monolink-nav" aria-label="MONOLINK view">
          <button type="button" aria-pressed={mode === 'controls'} onClick={() => setMode('controls')}>
            <SlidersHorizontal size={20} aria-hidden="true" /> Companion
          </button>
          <button type="button" aria-pressed={mode === 'session'} onClick={() => setMode('session')}>
            <ListMusic size={20} aria-hidden="true" /> Session
          </button>
        </nav>
        <LanCompanion viewMode={mode} connection={state.companion}
          onCommand={request => {
            const latest = adapter.getState();
            if (latest.pairing.phase !== 'connected' || latest.companion.status !== 'paired') {
              return Promise.resolve('rejected');
            }
            if (latest.companion.sessionId !== request.sessionId || latest.companion.revision !== request.revision) {
              return Promise.resolve('stale');
            }
            return adapter.submit(request);
          }} />
      </> : <section className="monolink-welcome" aria-labelledby="monolink-welcome-heading">
        <div className="monolink-remote-art" aria-hidden="true">
          <span><Laptop size={44} strokeWidth={1.35} /></span><i></i>
          <span className="monolink-signal"><Radio size={25} strokeWidth={1.5} /></span><i></i>
          <span><SlidersHorizontal size={34} strokeWidth={1.4} /></span>
        </div>
        <p className="monolink-eyebrow">YOUR TOUCH-FIRST STUDIO REMOTE</p>
        <h2 id="monolink-welcome-heading">Your Windows studio, within reach.</h2>
        <p>Use your phone to see the current MONOLITH session and adjust supported studio controls.</p>
        <button type="button" className="monolink-primary" disabled={!capable && !canBrowse} onClick={() => {
          if (canBrowse && !pairing && state.pairing.phase !== 'connected') setShowConnect(true);
          else if (capable) setDialogOpen(true);
        }}>
          {status === 'Pairing' ? 'View pairing' : actionRequired ? 'Resume setup'
            : state.pairing.phase === 'connected' ? 'View connection' : discovery ? 'Connect' : 'Pair with Windows'}
        </button>
        {capable
          ? <p className="monolink-note">{discovery ? 'Find nearby Windows studios on your trusted Wi-Fi.' : 'On Windows, open Studio Link to get a code. Both devices must be on the same trusted Wi-Fi.'}</p>
          : <p className="monolink-note">This build can’t pair with Windows. No project data or controls are available offline.</p>}
        {!dialogOpen && !showConnect && !discoveryBusy && !pairing && state.pairing.phase !== 'connected' && <MonoLinkRiff />}
      </section>}
    </main>
    <footer className="monolink-footer"><span>LOCAL WI-FI ONLY</span><span>No cloud relay · Windows keeps your project</span></footer>
    {canBrowse && discovery && showConnect && !connected && <MonoLinkConnect adapter={discovery}
      onDismiss={() => setShowConnect(false)} onManual={() => { setShowConnect(false); setDialogOpen(true); }} />}
    <LanPairingDialog open={capable && dialogOpen} capable={capable} state={state.pairing}
      onClose={() => {
        setDialogOpen(false);
        const phase = adapter?.getState().pairing.phase;
        if (phase === 'connecting' || phase === 'waiting-approval') {
          void adapter?.pairingAction({kind:'cancel'});
        }
      }} onAction={pairingAction} />
  </div>;
}
