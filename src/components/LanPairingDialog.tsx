import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { looksLikeLanPairingCode } from '../utils/lanPairingCode';
import './lan-pairing-dialog.css';

export type LanPairingIssue = 'permission' | 'network-loss' | 'expired' | 'declined' | 'failed';
export type LanPairingResult = 'ok' | LanPairingIssue;
export interface LanPairingInterface {
  id: string;
  label: string;
  address: string;
}
type Idle = { phase: 'unavailable' | 'connecting' | 'connected' };
type Problem = { phase: 'error'; issue: LanPairingIssue };
export type LanPairingState =
  | ({ role: 'host' } & (Idle | Problem
    | { phase: 'setup'; interfaces: readonly LanPairingInterface[] }
    | { phase: 'offering'; code: string; expiresAt: number }
    | { phase: 'approval'; requestId: string; deviceName: string }))
  | ({ role: 'guest' } & (Idle | Problem | { phase: 'setup' | 'waiting-approval' }));

export type LanPairingAction =
  | { kind: 'start'; interfaceId: string }
  | { kind: 'decide'; requestId: string; approved: boolean }
  | { kind: 'join'; code: string }
  | { kind: 'stop' | 'cancel' | 'disconnect' | 'request-permission' | 'reset' };

export interface LanPairingDialogProps {
  open: boolean;
  /** True only when the platform-specific gated pairing adapter is actually available. */
  capable: boolean;
  state: LanPairingState;
  onClose: () => void;
  /** Native adapter still owns all validation, approval expiry, and cancellation. */
  onAction?: (action: LanPairingAction) => Promise<LanPairingResult>;
}

const issueText: Record<LanPairingIssue, string> = {
  permission: 'Allow local network access on this device before trying again.',
  'network-loss': 'The local network changed or was lost. Rejoin the same trusted Wi-Fi as your other device, then start a new link.',
  expired: 'This pairing code expired. Start a new link on Windows.',
  declined: 'The pairing request was declined. Start a new link if you meant to connect.',
  failed: 'Studio Link couldn’t continue. Check that both devices are on the same trusted Wi-Fi and try again.',
};

export function LanPairingDialog(props: LanPairingDialogProps) {
  const { open, capable, state, onClose, onAction } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const active = open && capable && Boolean(onAction) && state.phase !== 'unavailable';

  useEffect(() => {
    const node = dialog.current;
    if (open && node && !node.open) node.showModal();
    if (!open && node?.open) node.close();
  }, [open]);

  // Mount pairing data only while available and visible; remounting on a
  // role/phase change prevents code drafts or API feedback leaking to a new flow.
  return (
    <dialog className="lan-pairing" ref={dialog} aria-labelledby={id}
      onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <div className="lan-pairing-head">
        <div><span className="lan-pairing-kicker">MONOLITH · LOCAL WI-FI</span>
          <h2 id={id}>Studio Link</h2></div>
        <button type="button" onClick={onClose}>Close</button>
      </div>
      {open && (active && onAction
        ? <PairingStep key={`${state.role}:${state.phase}`} state={state} onAction={onAction} />
        : <p role="status">Studio Link pairing isn’t available on this device.</p>)}
    </dialog>
  );
}

function PairingStep({ state, onAction }: { state: LanPairingState; onAction: NonNullable<LanPairingDialogProps['onAction']> }) {
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<LanPairingIssue>();
  const [invalid, setInvalid] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');
  const currentAction = useRef(0);
  const locked = useRef(false);
  const stopping = useRef(false);
  const guestCode = useRef<HTMLInputElement>(null);
  const offer = useRef<HTMLInputElement>(null);
  const expiry = state.role === 'host' && state.phase === 'offering' ? state.expiresAt : null;
  const [now, setNow] = useState(Date.now);
  const secs = expiry === null ? 0 : Math.max(0, Math.ceil((expiry - now) / 1000));
  const codeVisible = state.role === 'host' && state.phase === 'offering' &&
    Number.isFinite(state.expiresAt) && secs > 0 && looksLikeLanPairingCode(state.code);

  useEffect(() => {
    if (expiry === null) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [expiry]);
  useEffect(() => () => { currentAction.current++; }, []);

  async function act(action: LanPairingAction, interrupt = false) {
    if (locked.current && (!interrupt || stopping.current)) return;
    stopping.current = interrupt;
    const ticket = ++currentAction.current;
    locked.current = true;
    setBusy(true);
    setIssue(undefined);
    try {
      const result = await onAction(action);
      if (currentAction.current === ticket && result !== 'ok') setIssue(result);
    } catch {
      if (currentAction.current === ticket) setIssue('failed');
    } finally {
      if (currentAction.current === ticket) {
        locked.current = false;
        stopping.current = false;
        setBusy(false);
      }
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = guestCode.current;
    const code = input?.value.trim() ?? '';
    if (!looksLikeLanPairingCode(code)) {
      setInvalid(true);
      input?.focus();
      return;
    }
    if (input) input.value = '';
    setInvalid(false);
    void act({ kind: 'join', code });
  }

  async function copy() {
    if (!codeVisible || state.role !== 'host' || state.phase !== 'offering' || Date.now() >= state.expiresAt) return;
    try {
      await navigator.clipboard.writeText(state.code);
      setCopyStatus('Copied. Share it privately with the device you want to approve.');
    } catch {
      offer.current?.select();
      setCopyStatus('Select and copy the code manually.');
    }
  }

  const feedback = issue || (state.phase === 'error' ? state.issue : undefined);
  const actions = (() => {
    switch (state.phase) {
      case 'setup':
        if (state.role === 'host') return <>
          <h3>Connect an Android device</h3>
          <p>Choose the private Wi-Fi network this PC and your phone share. No internet relay is used.</p>
          {state.interfaces.length ? <>
            <label>Private network
              <select value={state.interfaces.some(item => item.id === selected) ? selected : ''}
                onChange={(event) => setSelected(event.currentTarget.value)}>
                <option value="">Choose a network</option>
                {state.interfaces.map(item => <option key={item.id} value={item.id}>
                  {item.label} · {item.address}
                </option>)}
              </select>
            </label>
            <button type="button" className="lan-pairing-primary"
              disabled={busy || !state.interfaces.some(item => item.id === selected)}
              onClick={() => void act({ kind: 'start', interfaceId: selected })}>Start link</button>
          </> : <p role="status">No eligible private Wi-Fi network found. Connect this PC to the same trusted Wi-Fi as your phone.</p>}
        </>;
        return <form onSubmit={submit} autoComplete="off">
          <h3>Link to Windows</h3>
          <p>On Windows, open Studio Link and start a link. Paste its private code below.</p>
          <label>Windows pairing code
            <input ref={guestCode} type="password" autoComplete="off" autoCapitalize="none"
              spellCheck={false} maxLength={128} required disabled={busy}
              aria-invalid={invalid} onInput={() => setInvalid(false)} />
          </label>
          {invalid && <p role="alert">Paste the full pairing code shown in MONOLITH on Windows.</p>}
          <button type="submit" className="lan-pairing-primary" disabled={busy}>Connect</button>
        </form>;
      case 'offering':
        return <>
          <h3>{codeVisible ? 'Pairing code' : 'Pairing code expired'}</h3>
          {codeVisible ? <>
            <p>Share this one-time code privately with your phone. You’ll still need to approve the device.</p>
            <label>Private pairing code
              <input ref={offer} readOnly value={state.code} spellCheck={false} autoComplete="off" />
            </label>
            <p>Expires in <time>{secs}s</time></p>
            <div className="lan-pairing-actions">
              <button type="button" className="lan-pairing-primary" onClick={() => void copy()}>Copy code</button>
              <button type="button" disabled={busy} onClick={() => void act({ kind: 'stop' })}>Stop link</button>
            </div>
            {copyStatus && <p role="status">{copyStatus}</p>}
          </> : <>
            <p>Stop this link and start another to issue a fresh code.</p>
            <button type="button" disabled={busy} onClick={() => void act({ kind: 'stop' })}>Stop link</button>
          </>}
        </>;
      case 'approval':
        return <>
          <h3>Approve this device?</h3>
          <p><strong><bdi>{state.deviceName.slice(0, 64)}</bdi></strong> is asking to join. Only approve a device you recognize.</p>
          <div className="lan-pairing-actions">
            <button type="button" disabled={busy}
              onClick={() => void act({ kind: 'decide', requestId: state.requestId, approved: false })}>Decline</button>
            <button type="button" className="lan-pairing-primary" disabled={busy}
              onClick={() => void act({ kind: 'decide', requestId: state.requestId, approved: true })}>Approve device</button>
            <button type="button" onClick={() => void act({ kind: 'stop' }, true)}>Stop link</button>
          </div>
        </>;
      case 'connecting':
      case 'waiting-approval':
        return <>
          <h3>{state.phase === 'connecting' ? 'Connecting…' : 'Waiting for Windows approval'}</h3>
          <p role="status">{state.phase === 'connecting'
            ? 'Setting up the local connection.' : 'Confirm the named device in Studio Link on Windows.'}</p>
          <button type="button"
            onClick={() => void act({ kind: state.role === 'host' ? 'stop' : 'cancel' }, true)}>
            {state.role === 'host' ? 'Stop link' : 'Cancel pairing'}
          </button>
        </>;
      case 'connected':
        return <>
          <h3>Device approved</h3>
          <p role="status">Connected over your local network.</p>
          <button type="button" disabled={busy}
            onClick={() => void act({ kind: state.role === 'host' ? 'stop' : 'disconnect' })}>
            {state.role === 'host' ? 'Stop link' : 'Disconnect'}
          </button>
        </>;
      case 'error':
        return <>
          <h3>Studio Link needs attention</h3>
          <button type="button" disabled={busy} onClick={() => void act({ kind: 'reset' })}>Back to setup</button>
        </>;
      default:
        return null;
    }
  })();

  return <div className="lan-pairing-step">
    {actions}
    {feedback && <p role="alert">{issueText[feedback] ?? issueText.failed}</p>}
    {feedback === 'permission' && state.role === 'guest' && <button type="button"
      className="lan-pairing-primary" disabled={busy}
      onClick={() => void act({ kind: 'request-permission' })}>Allow local network</button>}
  </div>;
}
