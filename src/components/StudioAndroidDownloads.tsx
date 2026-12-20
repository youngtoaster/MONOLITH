import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, ClipboardCopy, QrCode, Smartphone } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { engineBridge, isTauriRuntime } from '../engine/tauriBridge';
import { resolvePublicAndroidDownloads, type VerifiedPublicApk } from '../services/publicAndroidDownloads';

const products = {
  monolith: {
    name: 'MONOLITH',
    type: 'Standalone Android DAW',
    about: 'Write, record, edit, and mix music on Android. No Windows session is required.',
  },
  monolink: {
    name: 'MONOLINK',
    type: 'Android studio companion',
    about: 'A separate local Wi-Fi remote for a MONOLITH session running on Windows. Not a standalone DAW.',
  },
} as const;
type Product = keyof typeof products;
type Downloads = Awaited<ReturnType<typeof resolvePublicAndroidDownloads>>;
const empty: Downloads = { monolith: null, monolink: null };

export function StudioAndroidDownloads({ refreshKey = 0 }: { refreshKey?: number }) {
  const [selected, setSelected] = useState<Product | null>(null);
  const [downloads, setDownloads] = useState<Downloads>(empty);
  const [checking, setChecking] = useState(true);
  const [unverified, setUnverified] = useState(false);
  const triggers = useRef<Partial<Record<Product, HTMLButtonElement | null>>>({});

  useEffect(() => {
    const controller = new AbortController();
    setChecking(true);
    setUnverified(false);
    setDownloads(empty);
    void resolvePublicAndroidDownloads(undefined, controller.signal).then(next => {
      if (!controller.signal.aborted) setDownloads(next);
    }).catch(() => {
      if (!controller.signal.aborted) setUnverified(true);
    }).finally(() => {
      if (!controller.signal.aborted) setChecking(false);
    });
    return () => controller.abort();
  }, [refreshKey]);

  return <section className="news-panel news-android" aria-labelledby="news-android-title">
    <h3 id="news-android-title"><Smartphone size={18} aria-hidden="true" />Android apps</h3>
    <div className="news-android-cards">
      {(['monolith', 'monolink'] as const).map(key => {
        const product = products[key];
        const download = downloads[key];
        return <article className="news-android-card" key={key}>
          <p className="news-android-type">{product.type}</p>
          <h4>{product.name}</h4>
          <p>{product.about}</p>
          <p className="news-android-release">{checking ? 'Checking for a public APK…' : download
            ? `${download.version} · ${download.channel === 'preview' ? 'Preview' : 'Stable'}${key === 'monolink' ? ' · Pairing disabled' : ''}`
            : unverified ? 'Could not verify a public APK' : 'No verified public APK available'}</p>
          <button type="button" ref={node => { triggers.current[key] = node; }}
            aria-haspopup="dialog" onClick={() => setSelected(key)}>
            <QrCode size={16} aria-hidden="true" />{product.name} download
          </button>
        </article>;
      })}
    </div>
    {selected && <AndroidDownloadDialog product={selected} download={downloads[selected]}
      checking={checking} unverified={unverified} onDismiss={() => {
        triggers.current[selected]?.focus();
        setSelected(null);
      }} />}
  </section>;
}

function AndroidDownloadDialog({ product, download, checking, unverified, onDismiss }: {
  product: Product;
  download: VerifiedPublicApk | null;
  checking: boolean;
  unverified: boolean;
  onDismiss: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const linkField = useRef<HTMLInputElement>(null);
  const [feedback, setFeedback] = useState('');
  const { name, about } = products[product];

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    closeButton.current?.focus();
    return () => { element?.close(); };
  }, []);

  function dismiss() {
    dialog.current?.close();
    onDismiss();
  }

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setFeedback('Download link copied.');
    } catch {
      linkField.current?.focus();
      linkField.current?.select();
      setFeedback('Clipboard unavailable. Copy the selected link manually.');
    }
  }

  return <dialog className="news-android-dialog" ref={dialog} aria-labelledby="news-android-dialog-title"
    aria-describedby="news-android-description"
    onCancel={event => { event.preventDefault(); dismiss(); }}>
    <div className="news-android-dialog-head">
      <h2 id="news-android-dialog-title">{name} Android download</h2>
      <button type="button" ref={closeButton} onClick={dismiss}>Close</button>
    </div>
    <p id="news-android-description">{about}</p>
    {checking ? <p role="status">Checking for a public APK…</p> : download ? <>
      <p><strong>{download.version}</strong> · <span className="news-android-badge">{download.channel === 'preview'
        ? 'Android preview' : 'Stable Android release'}</span></p>
      {product === 'monolink' && <p>This public preview has pairing disabled.</p>}
      <figure>
        <QRCodeSVG className="news-android-code" value={download.url} size={232} marginSize={4}
          level="M" fgColor="#000000" bgColor="#ffffff" title={`QR code for the ${name} APK`}
          role="img" aria-label={`QR code for the ${name} APK`} />
        <figcaption>Scan with your Android phone to open the official GitHub APK.</figcaption>
      </figure>
      <label>Direct GitHub APK link<input ref={linkField} value={download.url} readOnly /></label>
      <div className="news-android-actions">
        <button type="button" onClick={() => void copy(download.url)}><ClipboardCopy size={16} aria-hidden="true" />Copy link</button>
        <a className="news-android-direct" href={download.url} target="_blank" rel="noopener noreferrer"
          aria-label={`Download ${name} Android APK from GitHub`} onClick={event => {
            if (!isTauriRuntime()) return;
            event.preventDefault();
            void engineBridge.openExternalUrl(download.url).catch(() => {
              setFeedback('Could not open the download. Copy the link or scan the QR code.');
            });
          }}>Download APK<ArrowUpRight size={15} aria-hidden="true" /></a>
      </div>
      <p aria-live="polite">{feedback}</p>
    </> : <p role="status">{unverified
      ? 'Could not verify the public download. Close this dialog and refresh Announcements to try again.'
      : `No verified public ${name} APK is available. A QR code and download link will appear here after publication.`}</p>}
  </dialog>;
}
