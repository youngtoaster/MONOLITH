import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { NearbyListing } from './nearbyListing';
import './monolink-nearby.css';

export function MonoLinkNearby({ adapter, close }: { adapter: NearbyListing; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const state = useSyncExternalStore(adapter.subscribe, adapter.getState);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    const stop = () => { void adapter.stop().catch(() => {}); };
    const onVisibility = () => { if (document.hidden) stop(); };
    if (!document.hidden) void adapter.search();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', stop);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', stop);
      stop();
      dialog?.close();
    };
  }, [adapter]);

  const candidates = state.phase === 'results'
    ? state.candidates.filter(candidate => candidate.expiresAt > Date.now()) : [];
  const status = {
    idle: 'Ready to search your Wi-Fi.',
    searching: 'Looking for MONOLITH studios…',
    none: 'No studios found. Make sure Studio Link is enabled on Windows.',
    results: 'Nearby studios found.',
    permission: 'MONOLINK doesn’t have local-network access.',
    error: 'Couldn’t search this Wi-Fi. Check the connection and try again.',
  }[state.phase];

  return <dialog ref={ref} className="monolink-nearby" aria-labelledby="monolink-nearby-title"
    onCancel={event => { event.preventDefault(); close(); }}>
    <header><div><p className="monolink-eyebrow">LOCAL WI-FI</p><h2 id="monolink-nearby-title">Connect to Windows</h2></div>
      <button type="button" onClick={close}>Close</button></header>
    <p>Enable Studio Link on Windows and connect both devices to the same trusted Wi-Fi.</p>
    <p role="status">{candidates.length === 0 && state.phase === 'results' ? 'Looking for MONOLITH studios…' : status}</p>
    {!!candidates.length && <ul aria-label="Nearby studios">{candidates.map(candidate =>
      <li key={candidate.candidateId}>{candidate.label}</li>)}</ul>}
    <p>Nearby studios are listed only. Pairing and project control aren’t available in this preview.</p>
    <button type="button" disabled={state.phase === 'searching' || state.phase === 'results'}
      onClick={() => { if (!document.hidden) void adapter.search(); }}>Search again</button>
  </dialog>;
}
