import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { StudioDiscoveryAdapter } from './contract';

export function MonoLinkConnect({ adapter, onDismiss, onManual }: {
  adapter: StudioDiscoveryAdapter;
  onDismiss: () => void;
  onManual: () => void;
}) {
  const state = useSyncExternalStore(
    listener => adapter.subscribe(listener), () => adapter.getState(),
  );
  const dialog = useRef<HTMLDialogElement>(null);
  const busy = useRef(false);
  const stopping = useRef(false);
  const [pending, setPending] = useState(false);
  const [closing, setClosing] = useState(false);
  const [notice, setNotice] = useState('');
  const [now, setNow] = useState(Date.now);
  const compare = state.phase === 'confirm' || state.phase === 'waiting' ? state : null;
  const candidates = state.phase === 'results' ? state.candidates : null;

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    void adapter.search().catch(() => setNotice('Could not search for studios. Try again or enter a code manually.'));
    return () => { element?.close(); };
  }, [adapter]);

  useEffect(() => {
    if (!compare && !candidates) return;
    const deadlines = compare ? [compare.expiresAt] : candidates!.map(candidate => candidate.expiresAt);
    const next = deadlines.filter(deadline => deadline > now).sort((a, b) => a - b)[0];
    if (next === undefined) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, Math.min(next - Date.now(), 1000)));
    return () => window.clearTimeout(timer);
  }, [compare, candidates, now]);

  async function perform(action: () => Promise<void>) {
    if (busy.current || stopping.current) return;
    busy.current = true;
    setPending(true);
    setNotice('');
    try { await action(); }
    catch { setNotice('Could not finish that action. Try again.'); }
    finally { busy.current = false; setPending(false); }
  }

  async function dismiss(manual = false) {
    // Stop must invalidate any enrollment before manual setup or dismissal.
    // It remains available during other pending operations.
    if (stopping.current) return;
    stopping.current = true;
    setClosing(true);
    try {
      await adapter.stop();
      if (manual) onManual(); else onDismiss();
    } catch {
      setNotice('Could not stop the search. Try closing again.');
    } finally {
      stopping.current = false;
      setClosing(false);
    }
  }

  const currentTime = Math.max(Date.now(), now);
  const studioAlias = /^MONOLITH Studio [A-Za-z0-9]{2,12}$/;
  const activeCandidates = candidates?.filter(candidate =>
    candidate.expiresAt > currentTime && studioAlias.test(candidate.label)) ?? [];
  const trusted = state.trusted.filter(device => studioAlias.test(device.label));
  const validCode = compare && /^\d{6}$/.test(compare.code) && compare.expiresAt > currentTime;
  const blocked = closing || pending;

  return <dialog ref={dialog} className="monolink-connect" aria-labelledby="monolink-connect-title"
    onCancel={event => { event.preventDefault(); void dismiss(); }}>
    <div className="monolink-connect-head">
      <div><p className="monolink-eyebrow">LOCAL WI-FI</p><h2 id="monolink-connect-title">Connect to Windows</h2></div>
      <button type="button" disabled={closing} onClick={() => void dismiss()}>Close</button>
    </div>
    <p>Open Studio Link in MONOLITH on Windows. Both devices must be on the same trusted Wi-Fi.</p>
    {adapter.listingOnly && <p role="note">Nearby listing test only. Pairing and project control are disabled in this tester.</p>}
    <section aria-label="Nearby studios">
      <div role="status">
        {state.phase === 'idle' && 'Ready to find nearby studios.'}
        {state.phase === 'searching' && 'Looking for MONOLITH studios…'}
        {(state.phase === 'none' || (candidates && !activeCandidates.length)) && 'No open studios found on this Wi-Fi.'}
        {state.phase === 'permission' && 'Allow MonoLink local-network access in Android Settings, then search again.'}
        {state.phase === 'error' && 'Couldn’t find nearby studios. Check Wi-Fi and try again.'}
        {state.phase === 'reconnecting' && 'Reconnecting to a trusted studio…'}
      </div>
      {!!activeCandidates.length && <ul>{activeCandidates.map(candidate =>
        <li key={candidate.candidateId}><button type="button" disabled={blocked || !!adapter.listingOnly} onClick={() => {
          const latest = adapter.getState();
          if (latest.phase === 'results' && latest.candidates.some(item =>
            item.candidateId === candidate.candidateId && item.expiresAt > Date.now())) {
            void perform(() => adapter.select(candidate.candidateId));
          }
        }}>{candidate.label}</button></li>)}</ul>}
      {compare && <div className="monolink-connect-compare">
        <h3>Compare pairing codes</h3>
        {validCode ? <>
          <p>Make sure this code matches the one on Windows. Only pair if the codes match.</p>
          <strong className="monolink-connect-pin" aria-label={`Pairing code ${compare.code.split('').join(' ')}`}>{compare.code}</strong>
          {compare.phase === 'waiting' && <p role="status">Approved on this phone. Waiting for approval on Windows…</p>}
        </> : <p role="status">This code is no longer available. Cancel and try again.</p>}
        <div className="monolink-connect-actions">
          {compare.phase === 'confirm' && <button type="button" className="monolink-primary" disabled={!validCode || blocked}
            onClick={() => {
              const latest = adapter.getState();
              if (latest.phase === 'confirm' && latest.attemptId === compare.attemptId &&
                latest.code === compare.code && latest.expiresAt > Date.now()) {
                void perform(() => adapter.approve(compare.attemptId));
              }
            }}>Codes match · Pair</button>}
          <button type="button" disabled={blocked} onClick={() => void perform(async () => {
            await adapter.cancel(compare.attemptId);
            await adapter.search();
          })}>Cancel pairing</button>
        </div>
      </div>}
      {!compare && state.phase !== 'reconnecting' && <div className="monolink-connect-actions">
        <button type="button" disabled={blocked || state.phase === 'searching'}
          onClick={() => void perform(() => adapter.search())}>Search again</button>
        {!adapter.listingOnly && <button type="button" disabled={blocked} onClick={() => void dismiss(true)}>Enter code manually</button>}
      </div>}
    </section>
    <section aria-labelledby="monolink-trusted-title">
      <h3 id="monolink-trusted-title">Trusted studios</h3>
      <label><input type="checkbox" checked={state.autoReconnect} disabled={blocked || !!compare || !!adapter.listingOnly}
        onChange={event => {
          const enabled = event.currentTarget.checked;
          void perform(() => adapter.setAutoReconnect(enabled));
        }} /> Reconnect automatically when MonoLink is open</label>
      {!trusted.length && <p>No trusted studios yet.</p>}
      {!!trusted.length && <ul>{trusted.map(device =>
        <li key={device.deviceId}><span>{device.label}</span>
          <button type="button" aria-label={`Forget ${device.label}`} disabled={blocked || !!compare}
            onClick={() => void perform(() => adapter.forget(device.deviceId))}>Forget</button></li>)}</ul>}
    </section>
    {notice && <p role="alert">{notice}</p>}
  </dialog>;
}
