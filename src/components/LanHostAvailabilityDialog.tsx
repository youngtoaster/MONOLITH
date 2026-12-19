import { useEffect, useId, useRef, useState } from 'react';
import { publicStudioHint } from '../utils/lanDiscoveryHint';
import { canSendHostDiscoveryAction, liveDiscoveryRequest, type LanHostDiscoveryAction, type LanHostDiscoveryState } from '../engine/lanHostDiscovery';
import type { LanPairingResult } from './LanPairingDialog';
import './lan-pairing-dialog.css';
import './lan-host-availability.css';

const statusText: Record<LanHostDiscoveryState['status'], string> = {
  off: 'Not available to other devices.',
  'waiting-project': 'Waiting for a project that can safely be shared.',
  advertising: 'Available to MonoLink on this Wi-Fi.',
  'network-loss': 'Wi-Fi is no longer eligible. Nothing is being advertised.',
  blocked: 'Availability paused. Nothing is being advertised.',
};

function readableDevice(name: string): string {
  return name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 64) || 'MonoLink device';
}

export function LanHostAvailabilityDialog({
  open, state, onClose, onAction,
}: {
  open: boolean;
  state: LanHostDiscoveryState;
  onClose(): void;
  onAction(action: LanHostDiscoveryAction): Promise<LanPairingResult>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const label = useId();
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (open && !node.open) node.showModal();
    if (!open && node.open) node.close();
  }, [open]);
  return <dialog className="lan-pairing lan-availability" ref={dialog} aria-labelledby={label}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="lan-pairing-head">
      <div><span className="lan-pairing-kicker">MONOLITH · LOCAL WI-FI</span><h2 id={label}>MonoLink availability</h2></div>
      <button type="button" onClick={onClose}>Close</button>
    </div>
    {open && state.supported && <HostSettings state={state} onAction={onAction} />}
  </dialog>;
}

function HostSettings({ state, onAction }: {
  state: LanHostDiscoveryState;
  onAction(action: LanHostDiscoveryAction): Promise<LanPairingResult>;
}) {
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [forgetting, setForgetting] = useState<string>();
  const [receipt, setReceipt] = useState<string>();
  const pairHeading = useId();
  const trustedHeading = useId();
  const [now, setNow] = useState(Date.now);
  const requestCount = useRef(0);
  const pendingAction = useRef<LanHostDiscoveryAction['kind'] | undefined>(undefined);
  const expires = state.pending?.expiresAt;
  const request = liveDiscoveryRequest(state, now);
  const receiptKey = request ? JSON.stringify([request.id, request.comparisonCode, request.expiresAt]) : undefined;
  const codesMatch = receiptKey !== undefined && receipt === receiptKey;
  const currentInterface = state.interfaces.find(option => option.id === state.interfaceId);
  const status = state.enabled
    ? (state.status === 'advertising' && !currentInterface ? 'network-loss' : state.status) : 'off';
  const hint = status === 'advertising' && state.studioSuffix ? publicStudioHint(state.studioSuffix) : null;
  const confirmForget = state.trustedDevices.find(device => device.id === forgetting);
  const selectedAvailable = state.interfaces.some(option => option.id === selected);
  const effectiveSelection = selectedAvailable ? selected : currentInterface?.id ?? '';

  useEffect(() => {
    if (expires === undefined) return;
    setNow(Date.now());
    const handle = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(handle);
  }, [expires]);
  useEffect(() => () => { requestCount.current++; }, []);

  async function dispatch(action: LanHostDiscoveryAction) {
    // Stop stays available while another native action is awaiting its reply.
    if (pendingAction.current && (action.kind !== 'disable' || pendingAction.current === 'disable')) return;
    if (!canSendHostDiscoveryAction(state, action, Date.now())) {
      setFeedback('This request is no longer available.');
      return;
    }
    const count = ++requestCount.current;
    pendingAction.current = action.kind;
    setBusy(true);
    setFeedback('');
    try {
      const result = await onAction(action);
      if (requestCount.current === count && result !== 'ok') {
        setFeedback('Couldn’t complete this change. Check the Wi-Fi connection and try again.');
      }
    } catch {
      if (requestCount.current === count) setFeedback('Couldn’t complete this change. Try again.');
    } finally {
      if (requestCount.current === count) {
        pendingAction.current = undefined;
        setBusy(false);
        setForgetting(undefined);
      }
    }
  }

  return <div className="lan-pairing-step">
    <p>Let trusted phones find MONOLITH while it’s open on your private Wi-Fi and a project can safely be shared.</p>
    <p role="status"><strong>{statusText[status]}</strong></p>
    {hint && <p>Look for <strong>{hint.instance}</strong> in MonoLink. The listing never includes your project name.</p>}
    {state.enabled ? <>
      {currentInterface && <p>Wi-Fi: <strong>{currentInterface.label}</strong></p>}
      <button type="button" onClick={() => void dispatch({ kind: 'disable' })}>Turn off availability</button>
    </> : <>
      {state.interfaces.length > 0 ? <label>Private Wi-Fi network
        <select value={effectiveSelection} onChange={event => setSelected(event.currentTarget.value)}>
          <option value="">Choose a network</option>
          {state.interfaces.map(option => <option key={option.id} value={option.id}>{option.label} · {option.address}</option>)}
        </select>
      </label> : <p>Connect to the same trusted Wi-Fi as your phone before enabling availability.</p>}
      <button type="button" className="lan-pairing-primary" disabled={busy || !effectiveSelection}
        onClick={() => void dispatch({ kind: 'enable', interfaceId: effectiveSelection })}>Make available to MonoLink</button>
    </>}

    {request && <section className="lan-availability-card" aria-labelledby={pairHeading}>
      <h3 id={pairHeading}>Pair a new phone</h3>
      <p><bdi>{readableDevice(request.displayName)}</bdi> wants to pair. Check that both screens show the same code, then press Pair on both. Decline to cancel this request.</p>
      <p className="lan-availability-code" aria-label="Comparison code"><bdi>{request.comparisonCode}</bdi></p>
      <label className="lan-availability-match">
        <input type="checkbox" checked={codesMatch} disabled={busy}
          onChange={event => setReceipt(event.currentTarget.checked ? receiptKey : undefined)} />
        Confirm that the codes match
      </label>
      <div className="lan-pairing-actions">
        <button type="button" disabled={busy} onClick={() => void dispatch({ kind: 'decide', requestId: request.id, approved: false })}>Decline</button>
        <button type="button" className="lan-pairing-primary" disabled={busy || !codesMatch}
          onClick={() => {
            if (codesMatch) void dispatch({ kind: 'decide', requestId: request.id, approved: true, matchConfirmed: true });
          }}>Pair</button>
      </div>
    </section>}

    <section className="lan-availability-card" aria-labelledby={trustedHeading}>
      <h3 id={trustedHeading}>Trusted phones</h3>
      <p>These phones don’t need another code when reconnecting. Forget a phone to make it pair again.</p>
      {state.trustedDevices.length > 0 ?
        <ul className="lan-availability-phones">{state.trustedDevices.map(device => <li key={device.id}>
          <bdi>{readableDevice(device.displayName)}</bdi>
          <button type="button" disabled={busy} onClick={() => setForgetting(device.id)}>Forget<span className="lan-availability-sr"> {readableDevice(device.displayName)}</span></button>
        </li>)}</ul> : <p>No trusted phones yet.</p>}
      {confirmForget && <div className="lan-availability-confirm">
        <p>Forget <bdi>{readableDevice(confirmForget.displayName)}</bdi>? This ends its link and requires approval to pair again.</p>
        <div className="lan-pairing-actions">
          <button type="button" disabled={busy} onClick={() => setForgetting(undefined)}>Keep trusted</button>
          <button type="button" className="lan-pairing-primary" disabled={busy}
            onClick={() => void dispatch({ kind: 'forget', deviceId: confirmForget.id })}>Forget this phone</button>
        </div>
      </div>}
    </section>
    {feedback && <p role="alert">{feedback}</p>}
  </div>;
}
