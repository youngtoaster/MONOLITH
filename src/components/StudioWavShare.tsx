import './studio-wav-share.css';

type WavTransferPhase = 'waiting' | 'transferring' | 'verifying' | 'ready' | 'failed' | 'declined' | 'canceled';
type WavFailureReason = 'expired' | 'disconnected' | 'rejected' | 'no-space' | 'invalid-wav' | 'integrity' | 'failed';

type StudioWavSelection = {
  label: string;
  byteLength?: number;
  recipientName?: string;
  offer: () => void;
};

type StudioWavIncoming = {
  senderName: string;
  clipName: string;
  byteLength: number;
  busy?: boolean;
  accept: () => void;
  decline: () => void;
};

type StudioWavTransfer = {
  direction: 'send' | 'receive';
  phase: WavTransferPhase;
  bytes?: number;
  byteLength?: number;
  reason?: WavFailureReason;
  cancel?: () => void;
  dismiss?: () => void;
};

export type StudioWavShareProps =
  | { enabled: false }
  | {
      enabled: true;
      role: 'host' | 'guest';
      selected?: StudioWavSelection;
      incoming?: StudioWavIncoming;
      transfer?: StudioWavTransfer;
    };

// Names are display-only. Never surface a filesystem path, invite, or endpoint
// if upstream passes one as a label by mistake.
function safeLabel(value: string | undefined, fallback: string): string {
  const name = value?.replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  if (!name || /[\\/]|^(?:file:|MONO-[-\w]{6,}$)|\?session=|#session=/i.test(name)) return fallback;
  return name.slice(0, 96);
}

function safeTotal(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const unit = value >= 1024 ** 2 ? 1024 ** 2 : 1024;
  return `${(value / unit).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit === 1024 ? 'KiB' : 'MiB'}`;
}

function transferStatus(transfer: StudioWavTransfer): string {
  const sending = transfer.direction === 'send';
  switch (transfer.phase) {
    case 'waiting': return sending ? 'Waiting for the guest to accept.' : 'Preparing to receive the WAV.';
    case 'transferring': return sending ? 'Sending the WAV.' : 'Receiving the WAV.';
    case 'verifying': return 'Checking that the WAV arrived intact.';
    case 'ready': return sending ? 'WAV copy delivered.' : 'WAV copy ready in this studio.';
    case 'declined': return 'The WAV offer was declined.';
    case 'canceled': return 'WAV sharing canceled.';
    case 'failed':
      switch (transfer.reason) {
        case 'expired': return 'This WAV offer expired. Ask the host to send a new one.';
        case 'disconnected': return 'The connection ended before the WAV was ready. Try again after reconnecting.';
        case 'rejected': return 'The studio could not accept this WAV offer.';
        case 'no-space': return 'There is not enough available storage for this WAV.';
        case 'invalid-wav': return 'This clip could not be shared as a WAV.';
        case 'integrity': return 'The WAV did not pass verification and was not made available.';
        default: return 'The WAV could not be shared. You can try again.';
      }
  }
}

export function StudioWavShare(props: StudioWavShareProps) {
  if (!props.enabled) return null;
  const { role, selected, incoming, transfer } = props;
  const offer = role === 'guest' ? incoming : undefined;
  const outgoing = role === 'host' ? selected : undefined;
  const busy = transfer?.phase === 'waiting' || transfer?.phase === 'transferring' || transfer?.phase === 'verifying';
  if (!outgoing && !offer && !transfer) return null;

  const incomingTotal = safeTotal(offer?.byteLength);
  const outgoingTotal = safeTotal(outgoing?.byteLength);
  const progressTotal = safeTotal(transfer?.byteLength);
  const progressBytes = progressTotal && Number.isSafeInteger(transfer?.bytes)
    ? Math.min(progressTotal, Math.max(0, transfer?.bytes ?? 0))
    : undefined;
  const progressLabel = transfer?.direction === 'send' ? 'WAV upload progress' : 'WAV download progress';

  return (
    <section className="studio-wav-share" aria-label="Studio WAV sharing">
      <header><h3>Share a WAV copy</h3></header>
      {outgoing && !busy && (
        <div className="studio-wav-card">
          <p>Selected clip: <strong>{safeLabel(outgoing.label, 'Audio clip')}</strong>
            {outgoingTotal ? <span> · {formatBytes(outgoingTotal)}</span> : null}
          </p>
          <p>{outgoing.recipientName
            ? <><strong>{safeLabel(outgoing.recipientName, 'The guest')}</strong> can choose whether to receive this copy.</>
            : 'The guest must accept before any audio is sent.'}</p>
          <button type="button" className="studio-wav-primary" onClick={outgoing.offer}>Offer WAV copy</button>
        </div>
      )}
      {offer && !busy && (
        <div className="studio-wav-card studio-wav-incoming">
          <p><strong>{safeLabel(offer.senderName, 'The studio host')}</strong> offered you a WAV copy of <strong>{safeLabel(offer.clipName, 'an audio clip')}</strong>
            {incomingTotal ? <span> · {formatBytes(incomingTotal)}</span> : null}.
          </p>
          <p>Accept to receive this WAV in the current studio.</p>
          <div className="studio-wav-actions">
            <button type="button" className="studio-wav-primary" onClick={offer.accept} disabled={offer.busy}>Accept WAV</button>
            <button type="button" onClick={offer.decline} disabled={offer.busy}>Decline</button>
          </div>
        </div>
      )}
      {transfer && (
        <div className="studio-wav-card">
          <p role={transfer.phase === 'failed' ? 'alert' : 'status'}>{transferStatus(transfer)}</p>
          {(transfer.phase === 'transferring' || transfer.phase === 'verifying') && (
            <div className="studio-wav-meter">
              <progress aria-label={progressLabel} max={progressTotal ?? 1} value={progressBytes}
                aria-valuetext={progressTotal && progressBytes !== undefined
                  ? `${formatBytes(progressBytes)} of ${formatBytes(progressTotal)}` : undefined} />
              {progressTotal && progressBytes !== undefined &&
                <span aria-hidden="true">{formatBytes(progressBytes)} / {formatBytes(progressTotal)}</span>}
            </div>
          )}
          {busy && transfer.cancel && <button type="button" onClick={transfer.cancel}>Cancel WAV share</button>}
          {!busy && transfer.dismiss && <button type="button" onClick={transfer.dismiss}>Dismiss WAV status</button>}
        </div>
      )}
    </section>
  );
}
