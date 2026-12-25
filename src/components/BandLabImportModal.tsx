import React, { useState } from 'react';
import { AudioLines } from 'lucide-react';
import { bandLabLengthWarning, suggestBandLabTempo } from '../engine/bandlabImport';
import { engineBridge, isTauriRuntime } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import type { ImportedAudioAsset } from '../types/daw';
import { StudioModalShell } from './StudioModalShell';

export function BandLabImportModal() {
  const open = useDawStore(s => s.bandLabModalOpen);
  const setOpen = useDawStore(s => s.setBandLabModalOpen);
  const decode = useDawStore(s => s.decodeBandLabStems);
  const commit = useDawStore(s => s.commitBandLabStems);
  const [stems, setStems] = useState<ImportedAudioAsset[]>([]);
  const [mixdownPath, setMixdownPath] = useState<string | null>(null);
  const [mixdown, setMixdown] = useState<ImportedAudioAsset | null>(null);
  const [bpm, setBpm] = useState('120');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;
  const warning = bandLabLengthWarning(stems);

  const chooseStems = async () => {
    setBusy(true);
    setError(null);
    try {
      const paths = await engineBridge.pickAudioFiles('Choose BandLab stems');
      if (!paths.length) return;
      const assets = await decode(paths);
      setStems(assets);
      setBpm(String(suggestBandLabTempo(assets, mixdown)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const chooseMixdown = async () => {
    setBusy(true);
    setError(null);
    try {
      const path = await engineBridge.pickAudioFile('Choose the BandLab mixdown');
      if (!path) return;
      setMixdownPath(path);
      const assets = await decode([path]);
      setMixdown(assets[0] ?? null);
      if (stems.length) setBpm(String(suggestBandLabTempo(stems, assets[0])));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const place = async () => {
    const tempo = Number(bpm);
    if (!stems.length) {
      setError('Choose the BandLab stems first.');
      return;
    }
    if (!Number.isFinite(tempo) || tempo < 40 || tempo > 260) {
      setError('Enter the song tempo BandLab showed, from 40 to 260 BPM.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await commit(stems, tempo, mixdownPath);
      setStems([]);
      setMixdown(null);
      setMixdownPath(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <StudioModalShell
      open={open}
      onClose={() => !busy && setOpen(false)}
      closeDisabled={busy}
      maxWidthClass="max-w-[560px]"
      ariaLabel="Import BandLab stems"
      accent="cyan"
      icon={<AudioLines size={15} className="text-[#38B2C4]" />}
      title="Import BandLab stems"
      subtitle="BandLab can still download mixdowns and stems. Keep the silence at the start of every file so the tracks line up."
      footer={
        <div className="flex w-full justify-end gap-2">
          <button type="button" className="studio-tools-button" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
          <button type="button" className="studio-tools-button studio-tools-emphasis" disabled={busy || !stems.length || !isTauriRuntime()} onClick={() => void place()}>
            {busy ? 'Working…' : 'Place stems'}
          </button>
        </div>
      }
    >
      <div className="studio-tools-stack">
        <section className="studio-tools-card">
          <h3 className="studio-tools-heading">Download from BandLab</h3>
          <p className="text-[12px] leading-relaxed text-studio-muted">
            In the BandLab Library, open the song menu and choose Download Stems. WAV is best. M4A and MP3 also import. On the phone app, export each track, then choose those files here.
          </p>
        </section>
        <section className="studio-tools-card">
          <div className="flex flex-wrap gap-2">
            <button type="button" className="studio-tools-button" disabled={busy || !isTauriRuntime()} onClick={() => void chooseStems()}>Choose stems</button>
            <button type="button" className="studio-tools-button" disabled={busy || !isTauriRuntime()} onClick={() => void chooseMixdown()}>Choose mixdown</button>
          </div>
          <p className="mt-2 text-[12px] text-studio-muted">
            {stems.length ? stems.length + ' stem' + (stems.length === 1 ? '' : 's') + ' ready' : 'No stems chosen yet'}
            {mixdown ? ' · mixdown ' + mixdown.title : ''}
          </p>
          {stems.length > 0 && (
            <ul className="mt-2 max-h-32 overflow-auto text-[12px] text-studio-ink">
              {stems.map(stem => <li key={stem.wav_relative_path}>{stem.title} · {stem.duration_seconds.toFixed(1)}s</li>)}
            </ul>
          )}
        </section>
        <label className="studio-tools-card flex flex-col gap-1.5">
          <span className="studio-tools-heading">Song tempo</span>
          <input className="studio-tools-input" inputMode="decimal" value={bpm} onChange={e => setBpm(e.target.value)} aria-label="Song tempo in BPM" />
          <span className="text-[11px] text-studio-muted">Use the BPM BandLab showed if the suggestion looks wrong.</span>
        </label>
        {warning && <p role="status" className="text-[12px] text-[#F2B15B]">{warning}</p>}
        {error && <p role="alert" className="text-[12px] text-[#FCA5A5]">{error}</p>}
      </div>
    </StudioModalShell>
  );
}
