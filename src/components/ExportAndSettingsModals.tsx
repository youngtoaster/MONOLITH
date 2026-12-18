import { MULTIPLAYER_ENABLED } from '../utils/features';
import { MIDI_INPUT_TIMINGS, type MidiInputTiming } from '../engine/midiInputTiming';
import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  CopyPlus,
  Download,
  Eye,
  FolderArchive,
  FolderOpen,
  HardDrive,
  Headphones,
  Link2,
  LogOut,
  Moon,
  Palette,
  Plug,
  Radio,
  RefreshCw,
  Save,
  Sliders,
  Sun,
  Upload,
  UserPlus,
  Users,
} from 'lucide-react';
import { UpdatesPage } from './UpdatesPage';
import { auxFeedbackTrack } from '../engine/auxRouting';
import { engineBridge, isTauriRuntime } from '../engine/tauriBridge';
import { RECORDING_AUDIO_SETTINGS_LOCK, useDawStore } from '../store/useDawStore';
import type { DitherMode, ExportFormat, ExportProgress, ExportResult, ExportScope } from '../types/daw';
import { computeLatencyMs, STREAMING_LUFS_PRESETS } from '../utils/dawMath';
import { STUDIO_THEMES } from '../utils/themes';
import { StudioModalShell } from './StudioModalShell';

export const ExportBounceModal: React.FC = () => {
  const open = useDawStore((s) => s.exportModalOpen);
  const cleanLogic = useDawStore(s => s.cleanLogicPlayback);
  const setOpen = useDawStore((s) => s.setExportModalOpen);
  const projectTitle = useDawStore((s) => s.projectTitle);
  const sampleRate = useDawStore((s) => s.audioSettings.sampleRate);
  const tracks = useDawStore((s) => s.tracks);
  const workspace = useDawStore((s) => s.workspace);
  const showToast = useDawStore((s) => s.showToast);

  const review = useDawStore(s => s.reviewAuxRouting);
  const limiter = tracks.find(t => t.kind === 'master')?.inserts.find(p => p.kind === 'clamp-limiter' && !p.bypass);
  const target = STREAMING_LUFS_PRESETS.find(p => p.id === limiter?.params.targetPreset);
  const initialCeiling = Number(limiter?.params.ceilingDbtp ?? -1);
  useEffect(() => {
    if (!open) return;
    setTargetLufs(target?.targetLufs ?? -14);
    setCeilingDbtp(Number.isFinite(initialCeiling) ? initialCeiling : -1);
    setDoneResult(null);
  }, [open, target, initialCeiling]);

  const [scope, setScope] = useState<ExportScope>('master');
  const [format, setFormat] = useState<ExportFormat>('wav-24');
  const [dither, setDither] = useState<DitherMode>('noise-shaped');
  const [exportSr, setExportSr] = useState<44100 | 48000 | 96000>(sampleRate);
  // The renderer normalizes each file separately. Never carry the master's
  // setting over to stems or a quiet part can come back as loud as the lead.
  const [normalizeByScope, setNormalizeByScope] = useState<Record<ExportScope, boolean>>({
    master: true,
    'track-stems': false,
    'bus-stems': false,
  });
  const normalizeLoudness = normalizeByScope[scope];
  const [targetLufs, setTargetLufs] = useState(-14.0);
  const [ceilingDbtp, setCeilingDbtp] = useState(-1.0);
  const [baseName, setBaseName] = useState(projectTitle || 'Monolith_Mix');
  const [outputDir, setOutputDir] = useState('');
  const [bouncing, setBouncing] = useState(false);
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const [stopping, setStopping] = useState<'requested' | 'settling' | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const attempt = useRef(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [doneResult, setDoneResult] = useState<(ExportResult & { outputDir: string }) | null>(null);

  useEffect(() => {
    if (!open) return;
    setBaseName(projectTitle || 'Monolith_Mix');
    setExportSr(sampleRate);
    setCancelled(false);
    setErrorMsg(null);
  }, [open, projectTitle, sampleRate]);

  useEffect(() => {
    if (open) setOutputDir(current => current || workspace?.bounces_dir || '');
    else setNormalizeByScope(prev => ({ master: prev.master, 'track-stems': false, 'bus-stems': false }));
  }, [open, workspace?.bounces_dir]);

  if (!open) return null;

  const feedbackBus = auxFeedbackTrack(tracks, errorMsg);
  const is16Bit = format === 'wav-16';
  const trackStemCount = tracks.filter((t) => t.kind === 'audio' || t.kind === 'midi').length;
  const busStemCount = tracks.filter((t) => t.kind === 'aux' || t.kind === 'master').length;

  const handleBrowseOutput = async () => {
    const picked = await engineBridge.pickFolder('Select Export Output Folder', outputDir || workspace?.bounces_dir);
    if (picked) {
      setOutputDir(picked);
      setErrorMsg(null);
    }
  };

  const publishing = progress?.stage === 'publishing' || stopping === 'settling';
  const renderPercent = progress?.stage === 'rendering' ? progress.percent : null;
  const status = publishing ? 'Finishing export…'
    : stopping ? 'Stopping export…'
    : progress?.stage === 'encoding' ? `Encoding file ${progress.file} of ${progress.total}`
    : renderPercent !== null ? `Rendering audio · ${renderPercent}%`
    : 'Preparing audio…';

  const cancel = async () => {
    if (!progress || publishing || stopping) return;
    const current = attempt.current;
    setStopping('requested');
    setErrorMsg(null);
    try {
      const reply = await engineBridge.cancelBounce(progress.jobId);
      // A late reply is neither a cancellation result nor permission to
      // interrupt the next export. Only the original bounce settles the UI.
      if (current === attempt.current && reply !== 'requested') setStopping('settling');
    } catch (err) {
      if (current !== attempt.current) return;
      setStopping(null);
      setErrorMsg(`Couldn't request cancellation. Retry or let the export finish. ${String(err)}`);
    }
  };

  const handleBounce = async () => {
    if (bouncing || engineBridge.bounceBusy) return;
    const dest = outputDir.trim() || workspace?.bounces_dir || '';
    if (!dest) {
      setErrorMsg('Choose an output folder first (or initialize your Projects Folder).');
      return;
    }
    ++attempt.current;
    setProgress(null);
    setStopping(null);
    setCancelled(false);
    setBouncing(true);
    setErrorMsg(null);
    setDoneResult(null);
    try {
      const res = await engineBridge.bounceOffline({
        scope,
        format,
        dither: is16Bit ? dither : 'none',
        sampleRate: exportSr,
        normalizeLoudness,
        targetLufs,
        ceilingDbtp,
        outputDir: dest,
        baseName: baseName.trim() || 'Monolith_Mix',
      }, setProgress);
      setErrorMsg(null);
      if (res === null) {
        setCancelled(true);
        return;
      }
      setDoneResult({ ...res, outputDir: res.output_dir || dest });
      // The native summary meters describe only the last file written.
      showToast(res.files.length === 1
        ? `Exported 1 file (${res.integrated_lufs.toFixed(1)} LUFS)`
        : `Exported ${res.files.length} files`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      ++attempt.current;
      setBouncing(false);
    }
  };

  return (
    <StudioModalShell
      open={open}
      onClose={() => setOpen(false)}
      closeDisabled={bouncing}
      maxWidthClass="max-w-[620px]"
      heightClass="max-h-[90vh]"
      ariaLabel="Offline Mixdown and Stems Bounce"
      accent="amber"
      icon={<Download size={15} className="text-[#E59A3C]" />}
      title="Export audio"
      footer={
        <div className="flex w-full items-center justify-end gap-2">
          {bouncing && (
            <div className="min-w-0 flex-1 pr-2 text-[12px] text-studio-ink">
              <div role="status" className="font-medium tabular-nums">{status}</div>
              {renderPercent !== null && !stopping && !publishing && (
                <div role="progressbar" aria-label="Rendering audio" aria-valuenow={renderPercent} aria-valuemin={0} aria-valuemax={100}
                  className="mt-1.5 h-1 overflow-hidden rounded-full bg-studio-line">
                  <div style={{ width: renderPercent + '%' }} className="h-full rounded-full bg-[#E59A3C]" />
                </div>
              )}
            </div>
          )}
          {cancelled && <div role="status" className="mr-auto text-[12px] text-studio-muted">Export cancelled. No files published.</div>}
          <button type="button" disabled={bouncing} onClick={() => setOpen(false)}
            className="h-9 px-4 rounded-[7px] hw-keycap border border-white/[0.08] text-[#D5DAE4] hover:text-white disabled:opacity-40">
            Close
          </button>
          {bouncing ? (
            <button type="button" disabled={!progress || !!stopping || publishing} onClick={() => void cancel()}
              className="h-9 shrink-0 rounded-[7px] border border-[#E59A3C]/60 px-4 font-semibold text-[#F2B15B] hover:bg-[#E59A3C]/10 disabled:opacity-50">
              Cancel bounce
            </button>
          ) : (
            <button type="button" disabled={!isTauriRuntime()} onClick={() => void handleBounce()}
              className="h-9 shrink-0 px-5 font-bold bg-[#E59A3C] hover:bg-[#EEAA54] disabled:opacity-50 text-[#08090E] rounded-[7px] shadow-[inset_0_1px_0_rgba(255,255,255,0.28)] transition-colors">
              Start Bounce
            </button>
          )}
        </div>
      }
      subtitle={cleanLogic ? 'Clean playback is on. Export uses the full mix with effects and routing, without the live volume limit.' : 'Export your mix or individual tracks as WAV, FLAC, or MP3.'}
    >
      {errorMsg && (
        <div role="alert" className="px-3.5 py-2.5 rounded-[7px] bg-[#D64550]/14 border border-[#D64550]/45 text-[#FCA5A5]">
          {errorMsg}
          {feedbackBus && (
            <button type="button" className="ml-2 underline" onClick={() => {
              setOpen(false);
              review(feedbackBus.id);
            }}>Review routing</button>
          )}
        </div>
      )}

        <fieldset disabled={bouncing} className="min-w-0 space-y-5">
          {/* Export Scope */}
          <div>
            <label className="block text-[10.5px] font-semibold uppercase tracking-[0.08em] text-studio-muted mb-1.5">
              Bounce Scope
            </label>
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { id: 'master', label: 'Master Stereo', sub: '1 stereo file' },
                  { id: 'track-stems', label: 'Track Stems', sub: `${trackStemCount} tracks` },
                  { id: 'bus-stems', label: 'Bus Stems', sub: `${busStemCount} buses` },
                ] as const
              ).map((item) => {
                const active = scope === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setScope(item.id)}
                    className={`p-2.5 rounded border text-left transition-colors ${
                      active
                        ? 'bg-[#20242E] border-[#E59A3C] text-studio-ink'
                        : 'bg-studio-base border-studio-line text-[#9BA1AF] hover:border-[#363B48]'
                    }`}
                  >
                    <div className="font-semibold text-[11.5px]">{item.label}</div>
                    <div className="text-[10px] font-mono text-[#7C8292]">{item.sub}</div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Format + Sample Rate */}
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1.5">
              <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-studio-muted">
                Output Format
              </span>
              <select
                value={format}
                onChange={(e) => setFormat(e.target.value as ExportFormat)}
                className="hw-well h-9 px-2.5 rounded border border-white/[0.08] text-studio-ink"
              >
                <option value="wav-24">WAV 24-bit PCM (Studio Standard)</option>
                <option value="wav-16">WAV 16-bit PCM (CD / Release)</option>
                <option value="wav-32f">WAV 32-bit Float (Headroom Master)</option>
                <option value="flac">FLAC 24-bit Lossless (Native Rust)</option>
                <option value="mp3-320">MP3 320 kbps CBR (Requires ffmpeg)</option>
              </select>
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-studio-muted">
                Render Sample Rate
              </span>
              <select
                value={exportSr}
                onChange={(e) => setExportSr(Number(e.target.value) as 44100 | 48000 | 96000)}
                className="hw-well h-9 px-2.5 rounded border border-white/[0.08] text-studio-ink"
              >
                <option value={44100}>44.1 kHz</option>
                <option value={48000}>48.0 kHz</option>
                <option value={96000}>96.0 kHz</option>
              </select>
            </label>
          </div>

          {/* Dither + Normalization */}
          <div className="grid grid-cols-2 gap-3 p-3 rounded bg-studio-base border border-studio-line">
            <label className="flex flex-col gap-1.5">
              <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-studio-muted">
                16-Bit Dither
              </span>
              <select
                value={is16Bit ? dither : 'none'}
                disabled={!is16Bit}
                onChange={(e) => setDither(e.target.value as DitherMode)}
                className="hw-well h-8 px-2 rounded border border-white/[0.08] text-studio-ink disabled:opacity-45"
              >
                <option value="noise-shaped">Noise-Shaped POW-R</option>
                <option value="tpdf">TPDF Triangular</option>
                <option value="none">None (Truncate)</option>
              </select>
            </label>

            <div className="flex flex-col gap-1.5">
              <label className="flex items-center gap-2 text-studio-ink cursor-pointer">
                <input
                  type="checkbox"
                  checked={normalizeLoudness}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setNormalizeByScope(prev => ({ ...prev, [scope]: checked }));
                  }}
                  className="accent-[#E59A3C]"
                />
                <span className="text-[11px] font-semibold">
                  {scope === 'master' ? 'EBU R128 Loudness Normalize' : 'Normalize each stem separately'}
                </span>
              </label>
              {scope !== 'master' && (
                <p className={`text-[11px] ${normalizeLoudness ? 'text-[#F2B15B]' : 'text-studio-muted'}`}>
                  {normalizeLoudness ? 'This can change the balance between stems.' : 'Off preserves the relative levels in your mix.'}
                </p>
              )}
              <div className="flex items-center gap-2 font-mono text-[11px]">
                <input
                  type="number"
                  aria-label="Target loudness (LUFS)"
                  step={0.5}
                  min={-24}
                  max={-6}
                  disabled={!normalizeLoudness}
                  value={targetLufs}
                  onChange={(e) => setTargetLufs(Number(e.target.value))}
                  className="w-16 h-7 px-2 rounded bg-[#15181F] border border-studio-line text-studio-ink disabled:opacity-40"
                />
                <span className="text-[#7C8292]">LUFS</span>
                <input
                  type="number"
                  aria-label="True peak ceiling (dBTP)"
                  step={0.1}
                  min={-3}
                  max={0}
                  disabled={!normalizeLoudness}
                  value={ceilingDbtp}
                  onChange={(e) => setCeilingDbtp(Number(e.target.value))}
                  className="w-16 h-7 px-2 rounded bg-[#15181F] border border-studio-line text-studio-ink disabled:opacity-40"
                />
                <span className="text-[#7C8292]">dBTP</span>
              </div>
            </div>
          </div>

          {/* Output Name + Folder */}
          <div className="space-y-2.5">
            <label className="flex flex-col gap-1">
              <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-studio-muted">
                File Prefix
              </span>
              <input
                type="text"
                value={baseName}
                onChange={(e) => setBaseName(e.target.value)}
                className="h-8 px-2.5 rounded bg-studio-base border border-studio-line font-mono text-studio-ink"
              />
            </label>
            <p className="text-[11px] text-studio-muted">
              {scope === 'master'
                ? 'Existing files stay intact. Repeat bounces get a numbered name.'
                : 'Each bounce creates a new folder for the complete stem set.'}
            </p>
            <div className="flex flex-col gap-1">
              <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-studio-muted">
                Output Directory
              </span>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={outputDir}
                  onChange={(e) => setOutputDir(e.target.value)}
                  placeholder="Select output folder..."
                  className="flex-1 h-8 px-2.5 rounded bg-studio-base border border-studio-line font-mono text-[11px] text-studio-ink"
                />
                <button
                  type="button"
                  onClick={handleBrowseOutput}
                  disabled={!isTauriRuntime()}
                  className="h-8 px-3 rounded bg-[#21252F] hover:bg-[#2A2F3C] border border-studio-line text-[11px] font-medium text-[#E4E7EE] flex items-center gap-1.5 disabled:opacity-40"
                >
                  <FolderOpen size={13} className="text-[#E59A3C]" />
                  Browse...
                </button>
              </div>
            </div>
          </div>
        </fieldset>

          {doneResult && (
            <div className="p-3 rounded bg-[#13221C] border border-[#45C486]/40 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-semibold text-[#66DCA2] flex items-center gap-1.5">
                  <CheckCircle2 size={14} />
                  Bounce Complete ({doneResult.files.length} file{doneResult.files.length === 1 ? '' : 's'})
                </span>
                {doneResult.files.length === 1 && (
                  <span className="text-[11px] font-mono text-[#D5E6DD]">
                    {doneResult.integrated_lufs.toFixed(1)} LUFS · {doneResult.true_peak_dbtp.toFixed(1)} dBTP
                  </span>
                )}
              </div>
              <div className="max-h-24 overflow-y-auto space-y-0.5 text-[10.5px] font-mono text-[#A6BEB2]">
                {doneResult.files.map((f) => (
                  <div key={f} className="truncate" title={f}>
                    {f}
                  </div>
                ))}
              </div>
              {doneResult.outputDir && (
                <button
                  type="button"
                  onClick={() => void engineBridge.openPathInExplorer(doneResult.outputDir)}
                  className="h-7 px-2.5 rounded bg-[#1B332A] hover:bg-[#234337] text-[11px] font-semibold text-[#7CE7B2] flex items-center gap-1.5"
                >
                  <FolderOpen size={12} />
                  Open Output Folder in Explorer
                </button>
              )}
            </div>
          )}


    </StudioModalShell>
  );
};

const settingsPages = [
  { name: 'Audio', icon: Headphones },
  { name: 'MIDI', icon: Plug },
  { name: 'Appearance', icon: Palette },
  { name: 'Updates', icon: Download },
  ...(MULTIPLAYER_ENABLED ? [{ name: 'Collaboration', icon: Users }] : []),
];

export const AudioSettingsModal: React.FC = () => {
  const [page, setPage] = useState('Audio');
  const open = useDawStore((s) => s.audioSettingsModalOpen);
  const setOpen = useDawStore((s) => s.setAudioSettingsModalOpen);
  const settings = useDawStore((s) => s.audioSettings);
  const audioBusy = useDawStore(s => s.audioConfigBusy);
  const audioError = useDawStore(s => s.audioConfigError);
  const audioLocked = useDawStore(s => s.isRecording || s.recordingTransition);
  const update = useDawStore((s) => s.updateAudioSettings);
  const toggleMidi = useDawStore((s) => s.toggleMidiInputPort);
  const midiPortBusy = useDawStore(s => s.midiPortBusy);
  const midiPortError = useDawStore(s => s.midiPortError);
  const midiInputTiming = useDawStore(s => s.midiInputTiming);
  const setMidiInputTiming = useDawStore(s => s.setMidiInputTiming);
  const recording = useDawStore(s => s.isRecording);
  const refreshHardware = useDawStore((s) => s.refreshHardwareInventory);
  const themeMode = useDawStore((s) => s.themeMode);
  const studioTheme = useDawStore((s) => s.studioTheme);
  const riffEnabled = useDawStore(s => s.riffEnabled);
  const setRiffEnabled = useDawStore(s => s.setRiffEnabled);
  const setThemeMode = useDawStore((s) => s.setThemeMode);
  const setStudioTheme = useDawStore((s) => s.setStudioTheme);

  const collabStatus = useDawStore((s) => s.collabStatus);
  const collabRoomCode = useDawStore((s) => s.collabRoomCode);
  const collabInviteUrl = useDawStore((s) => s.collabInviteUrl);
  const collabSelfPeerId = useDawStore((s) => s.collabSelfPeerId);
  const collabDisplayName = useDawStore((s) => s.collabDisplayName);
  const collabPeers = useDawStore((s) => s.collabPeers);
  const collabMultiplayerView = useDawStore((s) => s.collabMultiplayerView);
  const collabError = useDawStore((s) => s.collabError);
  const setCollabDisplayName = useDawStore((s) => s.setCollabDisplayName);
  const setCollabMultiplayerView = useDawStore((s) => s.setCollabMultiplayerView);
  const createMultiplayerSession = useDawStore((s) => s.createMultiplayerSession);
  const joinMultiplayerSession = useDawStore((s) => s.joinMultiplayerSession);
  const leaveMultiplayerSession = useDawStore((s) => s.leaveMultiplayerSession);
  const showToast = useDawStore((s) => s.showToast);

  const [nameDraft, setNameDraft] = useState(collabDisplayName);
  const [joinInput, setJoinInput] = useState('');
  const [collabBusy, setCollabBusy] = useState(false);
  const [copiedTarget, setCopiedTarget] = useState<'link' | 'code' | null>(null);

  useEffect(() => {
    setNameDraft(collabDisplayName);
  }, [collabDisplayName]);

  useEffect(() => {
    if (open) {
      void refreshHardware();
      void useDawStore.getState().refreshUpdatePrefs();
    }
  }, [open, refreshHardware]);

  if (!open) return null;

  const isCollabActive = collabStatus === 'connected' || collabStatus === 'reconnecting';

  const handleCreateCollab = async () => {
    setCollabBusy(true);
    try {
      await createMultiplayerSession(nameDraft);
    } catch {
      // Error surfaced via collabError state
    } finally {
      setCollabBusy(false);
    }
  };

  const handleJoinCollab = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!joinInput.trim()) return;
    setCollabBusy(true);
    try {
      await joinMultiplayerSession(joinInput, nameDraft);
      setJoinInput('');
    } catch {
      // Error surfaced via collabError state
    } finally {
      setCollabBusy(false);
    }
  };

  const handleCopyValue = async (value: string, kind: 'link' | 'code') => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedTarget(kind);
      showToast(kind === 'link' ? 'Invite link copied to clipboard' : 'Session code copied');
      setTimeout(() => setCopiedTarget(null), 1800);
    } catch {
      showToast(value);
    }
  };

  const latency = computeLatencyMs(
    settings.sampleRate,
    settings.bufferSize,
    settings.driver === 'ASIO' ? 'ASIO' : 'WASAPI'
  );
  const outputOptions = Array.from(
    new Set([...(settings.availableOutputs ?? []), settings.outputDevice].filter(Boolean))
  );
  const inputOptions = Array.from(
    new Set([...(settings.availableInputs ?? []), settings.inputDevice].filter(Boolean))
  );

  return (
    <StudioModalShell
      open={open}
      onClose={() => setOpen(false)}
      maxWidthClass="max-w-[850px]"
      heightClass="h-[min(610px,90dvh)]"
      ariaLabel="Studio Settings"
      accent="cyan"
      icon={<Sliders size={16} />}
      title="Studio Settings"
      bodyClassName="settings-layout"
    >
      <nav className="settings-pages" aria-label="Settings pages">
        {settingsPages.map(({ name, icon: Icon }) => (
          <button key={name} type="button" aria-current={page === name ? 'page' : undefined}
            onClick={() => setPage(name)}>
            <Icon size={17} aria-hidden="true" />{name}
          </button>
        ))}
      </nav>
      <section key={page} className="settings-page" aria-labelledby="settings-page-heading">
        <header className="settings-page-header">
          <h2 id="settings-page-heading">{page}</h2>
          {(page === 'Audio' || page === 'MIDI') && (
        <button
          type="button"
          onClick={() => void refreshHardware()}
          disabled={midiPortBusy !== null}
          className="h-8 px-3 disabled:opacity-50 rounded-[6px] hw-keycap border border-white/[0.09] text-[11px] font-medium text-[#E0E5EE] flex items-center gap-1.5"
        >
          <RefreshCw size={12} className="text-[#38B2C4]" />
          <span>Refresh Hardware</span>
        </button>
          )}
        </header>
      {page === 'Audio' && <>
      <div className="px-3.5 py-2.5 rounded-[8px] hw-well border border-white/[0.08] flex items-center justify-between gap-3">
        <span className="text-[11px] font-mono text-[#A6AEBE] flex items-center gap-2">
          <span
            className={`w-2 h-2 rounded-full ${
              settings.streamActive ? 'bg-[#45C486]' : 'bg-[#E59A3C]'
            }`}
          />
          {settings.streamActive
            ? 'WASAPI Hardware Output Active'
            : 'Offline / Virtual Clock Active (no audio device bound)'}
        </span>
        <span className="text-[11px] font-mono text-[#69CDDC]">
          Roundtrip ~{latency.roundTripMs.toFixed(1)} ms
        </span>
      </div>

      {audioLocked || audioBusy ? <p role="status" id="audio-settings-status" className="text-[12px] text-[#F3C08A]">
        {audioLocked ? RECORDING_AUDIO_SETTINGS_LOCK : 'Applying audio device settings…'}
      </p> : null}
      {audioError && <p role="alert" className="text-[12px] text-[#F9A3A3] break-words">{audioError}</p>}
      <fieldset disabled={audioLocked || audioBusy}
        aria-describedby={audioLocked || audioBusy ? 'audio-settings-status' : undefined}
        className="grid min-w-0 gap-3 disabled:opacity-50">
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1.5">
              <span className="text-studio-muted">Windows Audio Backend</span>
              <select
                value={settings.driver}
                onChange={(e) =>
                  update({ driver: e.target.value as 'WASAPI' | 'WASAPI Shared' })
                }
                className="hw-well h-8 border border-white/[0.08] rounded-[5px] px-2.5 text-studio-ink"
              >
                <option value="WASAPI">Windows WASAPI</option>
                <option value="WASAPI Shared">WASAPI Shared Low-Latency</option>
              </select>
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="text-studio-muted">Sample Rate</span>
              <select
                value={settings.sampleRate}
                onChange={(e) =>
                  update({ sampleRate: Number(e.target.value) as 44100 | 48000 | 96000 })
                }
                className="hw-well h-8 border border-white/[0.08] rounded-[5px] px-2.5 text-studio-ink"
              >
                <option value={44100}>44,100 Hz</option>
                <option value={48000}>48,000 Hz</option>
                <option value={96000}>96,000 Hz</option>
              </select>
            </label>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1.5">
              <span className="text-studio-muted">Output Device</span>
              <select
                value={settings.outputDevice}
                onChange={(e) => update({ outputDevice: e.target.value })}
                className="hw-well h-8 border border-white/[0.08] rounded-[5px] px-2.5 text-studio-ink"
              >
                <option value="">Windows default</option>
                {outputOptions.map(dev => <option key={dev} value={dev}>{dev}</option>)}
              </select>
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="text-studio-muted">Input Device (Mic / Interface)</span>
              <select
                value={settings.inputDevice}
                onChange={(e) => update({ inputDevice: e.target.value })}
                className="hw-well h-8 border border-white/[0.08] rounded-[5px] px-2.5 text-studio-ink"
              >
                {inputOptions.length === 0 ? (
                  <option value="">No input device detected</option>
                ) : (
                  inputOptions.map((dev) => (
                    <option key={dev} value={dev}>
                      {dev}
                    </option>
                  ))
                )}
              </select>
            </label>
          </div>

          <div className="grid grid-cols-2 gap-3 items-center">
            <label className="flex flex-col gap-1.5">
              <span className="text-studio-muted">Buffer Size (Samples)</span>
              <select
                value={settings.bufferSize}
                onChange={(e) =>
                  update({
                    bufferSize: Number(e.target.value) as 64 | 128 | 256 | 512 | 1024,
                  })
                }
                className="hw-well h-8 border border-white/[0.08] rounded-[5px] px-2.5 text-studio-ink"
              >
                {[64, 128, 256, 512, 1024].map((sz) => (
                  <option key={sz} value={sz}>
                    {sz} samples
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center gap-2 mt-4 cursor-pointer text-[#E4E7EE]">
              <input
                type="checkbox"
                checked={settings.directMonitoring}
                onChange={(e) => update({ directMonitoring: e.target.checked })}
                className="accent-[#E59A3C]"
              />
              <Headphones size={14} className="text-[#E59A3C]" />
              Zero-Latency Direct Input Monitor
            </label>
          </div>

      </fieldset>
      </>}
      {page === 'MIDI' && <>
          <div className="space-y-1.5">
            <label className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-studio-ink">
              MIDI input quantize
              <select
                value={midiInputTiming}
                onChange={e => setMidiInputTiming(e.target.value as MidiInputTiming)}
                disabled={recording}
                aria-describedby="midi-input-timing-help"
                className="hw-well h-8 min-w-36 border border-white/[0.08] rounded-[5px] px-2.5 text-studio-ink disabled:opacity-50"
              >
                {Object.entries(MIDI_INPUT_TIMINGS).map(([key, { label }]) =>
                  <option key={key} value={key}>{label}</option>)}
              </select>
            </label>
            <p id="midi-input-timing-help" className="text-[11.5px] text-studio-muted">
              {recording ? 'Stop recording to change input timing.' : midiInputTiming === 'played'
                ? 'Keep the timing of your performance. Existing notes stay unchanged.'
                : 'Snap new notes to the grid. Quick repeats stay separate. Existing notes stay unchanged.'}
            </p>
          </div>
          {/* Hardware MIDI Inputs */}
          <div className="pt-2 border-t border-studio-line space-y-2">
            <div className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-studio-muted">
              Detected MIDI Controllers ({settings.midiInputs.length})
            </div>
            {midiPortError && <p role="alert" className="text-[12px] text-[#F9A3A3] break-words">{midiPortError}</p>}
            {settings.midiInputs.length === 0 ? (
              <div className="px-3 py-3 rounded bg-studio-base border border-dashed border-studio-line text-[11.5px] text-[#7D8494]">
                No USB/DIN MIDI hardware controllers detected. Connect a keyboard and click{' '}
                <strong className="text-[#C8CDD8]">Refresh Hardware</strong>, or play using KeyMatrix Virtual Keyboard.
              </div>
            ) : (
              <div className="space-y-1.5 max-h-36 overflow-y-auto">
                {settings.midiInputs.map((port) => (
                  <label
                    key={port.id}
                    className="flex items-center justify-between px-3 py-2 rounded bg-studio-base border border-studio-line cursor-pointer hover:border-studio-line"
                  >
                    <span className="font-mono text-[11.5px] text-studio-ink break-words min-w-0">{port.name}</span>
                    {midiPortBusy === port.id && <span role="status" className="mx-2 text-[11px] text-studio-muted">
                      {port.enabled ? 'Disconnecting…' : 'Connecting…'}
                    </span>}
                    <input
                      type="checkbox"
                      aria-label={port.name}
                      checked={port.enabled}
                      disabled={midiPortBusy !== null}
                      onChange={() => void toggleMidi(port.id)}
                      className="accent-[#38B2C4] disabled:opacity-50"
                    />
                  </label>
                ))}
              </div>
            )}
          </div>

      </>}
      {page === 'Appearance' && <>
          <label className="flex cursor-pointer items-center justify-between gap-3 rounded border border-studio-line p-3">
            <span>
              <span className="block text-sm font-semibold">RIFF mascot</span>
              <span className="block text-xs text-studio-muted">Show the animated studio buddy.</span>
            </span>
            <input type="checkbox" aria-label="RIFF mascot" checked={riffEnabled === true}
              onChange={event => setRiffEnabled(event.currentTarget.checked)} />
          </label>
          {/* Appearance Mode (Light / Dark) & Studio Themes */}
          <div id="studio-appearance" className="pt-3 border-t border-studio-line space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-studio-muted flex items-center gap-1.5">
                <Palette size={12} className="text-[#E59A3C]" />
                <span>Appearance &amp; Studio Theme</span>
              </div>

              <div
                role="group"
                aria-label="Color Mode"
                className="hw-well p-1 rounded-[7px] border border-white/[0.08] flex items-center gap-1"
              >
                <button
                  type="button"
                  aria-pressed={themeMode === 'dark'}
                  onClick={() => setThemeMode('dark')}
                  className={`h-7 px-3 rounded-[5px] text-[11px] font-semibold flex items-center gap-1.5 transition-colors ${
                    themeMode === 'dark'
                      ? 'bg-[#222632] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.09)]'
                      : 'text-[#8B93A4] hover:text-white'
                  }`}
                >
                  <Moon size={12} className="text-[#38B2C4]" />
                  <span>Dark Mode</span>
                </button>
                <button
                  type="button"
                  aria-pressed={themeMode === 'light'}
                  onClick={() => setThemeMode('light')}
                  className={`h-7 px-3 rounded-[5px] text-[11px] font-semibold flex items-center gap-1.5 transition-colors ${
                    themeMode === 'light'
                      ? 'bg-[#E59A3C] text-[#08090E] shadow-[inset_0_1px_0_rgba(255,255,255,0.3)]'
                      : 'text-[#8B93A4] hover:text-white'
                  }`}
                >
                  <Sun size={12} />
                  <span>Light Mode</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {STUDIO_THEMES.map((t) => {
                const active = studioTheme === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setStudioTheme(t.id)}
                    className={`p-2.5 rounded-[8px] border text-left flex items-center gap-2.5 transition-all ${
                      active
                        ? 'bg-[#1D212A] border-[#E59A3C] shadow-[0_0_0_1px_rgba(229,154,60,0.22)]'
                        : 'hw-well border-white/[0.07] hover:border-white/[0.18]'
                    }`}
                  >
                    <div className="flex flex-col gap-1 shrink-0">
                      <span
                        className="w-3.5 h-3.5 rounded-full border border-black/30"
                        style={{ backgroundColor: t.accentPrimary }}
                      />
                      <span
                        className="w-3.5 h-3.5 rounded-full border border-black/30"
                        style={{ backgroundColor: t.accentSecondary }}
                      />
                    </div>
                    <div className="min-w-0">
                      <div className="text-[11.5px] font-semibold text-studio-ink truncate flex items-center gap-1.5">
                        <span>{t.name}</span>
                        {active && (
                          <span className="text-[9px] font-mono uppercase px-1.5 py-0.5 rounded bg-[#E59A3C]/20 text-[#F2B15B]">
                            Active
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] text-[#8B93A4] truncate mt-0.5">{t.tagline}</div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

      </>}
      {page === 'Updates' && <UpdatesPage />}
      {/* Invite to Session — Real-Time Multiplayer Collaboration */}
      {MULTIPLAYER_ENABLED && page === 'Collaboration' && <div
        data-testid="invite-session-section"
        className="p-3.5 rounded-[9px] bg-[#0E1015] border border-[#38B2C4]/28 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <UserPlus size={14} className="text-[#38B2C4]" />
            <span className="text-[11px] font-bold uppercase tracking-[0.08em] text-[#ECEEF4]">
              Invite to Session · Live Multiplayer
            </span>
          </div>
          <span
            data-testid="collab-status-badge"
            className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[4px] font-mono text-[10px] ${
              collabStatus === 'connected'
                ? 'bg-[#45C486]/18 text-[#7CE7B2] border border-[#45C486]/35'
                : collabStatus === 'reconnecting' || collabStatus === 'connecting'
                  ? 'bg-[#E59A3C]/18 text-[#F2B15B] border border-[#E59A3C]/35'
                  : 'bg-white/[0.05] text-studio-muted border border-white/[0.08]'
            }`}
          >
            <Radio size={10} />
            <span>
              {collabStatus === 'connected'
                ? `Live · ${collabPeers.length} Online`
                : collabStatus === 'reconnecting'
                  ? 'Reconnecting...'
                  : collabStatus === 'connecting'
                    ? 'Connecting...'
                    : 'Solo Mode'}
            </span>
          </span>
        </div>

        <p className="text-[11px] text-studio-muted leading-relaxed">
          Collaborate in real time over WebSockets. Invited producers see your live cursor on the
          timeline and receive instant project updates across tracks, clips, mixer faders, and MIDI.
        </p>

        {collabError && (
          <div
            role="alert"
            className="px-3 py-2 rounded-[6px] bg-[#D64550]/15 border border-[#D64550]/45 text-[11px] text-[#FCA5A5]"
          >
            {collabError}
          </div>
        )}

        <div className="flex flex-wrap items-end gap-2">
          <label className="flex-1 min-w-[160px] flex flex-col gap-1">
            <span className="text-[10px] font-semibold uppercase tracking-[0.07em] text-studio-muted">
              Your Studio Name
            </span>
            <input
              type="text"
              data-testid="collab-display-name-input"
              value={nameDraft}
              maxLength={28}
              onChange={(e) => setNameDraft(e.target.value)}
              onBlur={() => setCollabDisplayName(nameDraft)}
              placeholder="Producer"
              className="hw-well h-8 px-2.5 rounded-[5px] border border-white/[0.09] text-[11.5px] text-studio-ink"
            />
          </label>

          {!isCollabActive ? (
            <button
              type="button"
              data-testid="create-session-btn"
              disabled={collabBusy}
              onClick={() => void handleCreateCollab()}
              className="h-8 px-3.5 rounded-[6px] bg-[#38B2C4] hover:bg-[#49C2D4] disabled:opacity-50 text-[#07090C] text-[11px] font-bold flex items-center gap-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.28)] transition-colors whitespace-nowrap"
            >
              <Link2 size={13} />
              <span>{collabBusy ? 'Starting...' : 'Create & Invite to Session'}</span>
            </button>
          ) : (
            <button
              type="button"
              data-testid="leave-session-btn"
              onClick={leaveMultiplayerSession}
              className="h-8 px-3 rounded-[6px] bg-[#D64550]/18 hover:bg-[#D64550]/30 border border-[#D64550]/45 text-[#FCA5A5] text-[11px] font-semibold flex items-center gap-1.5 transition-colors whitespace-nowrap"
            >
              <LogOut size={12} />
              <span>Leave Session</span>
            </button>
          )}
        </div>

        {!isCollabActive ? (
          <form onSubmit={(e) => void handleJoinCollab(e)} className="flex items-center gap-2 pt-1">
            <input
              type="text"
              data-testid="join-session-input"
              value={joinInput}
              onChange={(e) => setJoinInput(e.target.value)}
              placeholder="Paste session invite link or code (e.g. MONO-4F9A1C2E)"
              className="hw-well flex-1 h-8 px-2.5 rounded-[5px] border border-white/[0.08] font-mono text-[11px] text-studio-ink placeholder:text-[#5C6270]"
            />
            <button
              type="submit"
              data-testid="join-session-btn"
              disabled={collabBusy || !joinInput.trim()}
              className="h-8 px-3.5 rounded-[6px] hw-keycap border border-white/[0.1] text-[11px] font-semibold text-studio-ink hover:text-white disabled:opacity-40 whitespace-nowrap"
            >
              Join Session
            </button>
          </form>
        ) : (
          <div className="space-y-2.5 pt-1 border-t border-white/[0.07]">
            {/* Shareable Invite Link & Room Code */}
            <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-2 items-center">
              <div className="flex items-center gap-1.5 min-w-0 hw-well h-8 px-2.5 rounded-[5px] border border-white/[0.08]">
                <span className="text-[9.5px] uppercase font-semibold text-[#7D8494] shrink-0">
                  Invite URL
                </span>
                <input
                  type="text"
                  readOnly
                  data-testid="collab-invite-link"
                  aria-label="Session Invite Link"
                  value={collabInviteUrl ?? ''}
                  onFocus={(e) => e.currentTarget.select()}
                  className="flex-1 min-w-0 bg-transparent font-mono text-[10.5px] text-[#8EE2EE] outline-none"
                />
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  data-testid="copy-invite-link-btn"
                  onClick={() => collabInviteUrl && void handleCopyValue(collabInviteUrl, 'link')}
                  className="h-8 px-2.5 rounded-[5px] bg-[#E59A3C] hover:bg-[#EEAA54] text-[#08090E] text-[10.5px] font-bold flex items-center gap-1.5 transition-colors"
                >
                  {copiedTarget === 'link' ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedTarget === 'link' ? 'Copied Link' : 'Copy Invite Link'}</span>
                </button>
                <button
                  type="button"
                  data-testid="collab-room-code"
                  title="Copy Session Code"
                  onClick={() => collabRoomCode && void handleCopyValue(collabRoomCode, 'code')}
                  className="h-8 px-2.5 rounded-[5px] hw-keycap border border-white/[0.09] font-mono text-[10.5px] text-[#DCE0EA] hover:text-white flex items-center gap-1 transition-colors"
                >
                  <span>{collabRoomCode}</span>
                  {copiedTarget === 'code' ? (
                    <Check size={11} className="text-[#45C486]" />
                  ) : (
                    <Copy size={11} className="text-studio-muted" />
                  )}
                </button>
              </div>
            </div>

            {/* Multiplayer View Toggle + Live Collaborator Roster */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-[11px] text-[#DCE0EA] cursor-pointer">
                <input
                  type="checkbox"
                  data-testid="multiplayer-view-toggle"
                  checked={collabMultiplayerView}
                  onChange={(e) => setCollabMultiplayerView(e.target.checked)}
                  className="accent-[#38B2C4]"
                />
                <Eye size={13} className="text-[#38B2C4]" />
                <span>Multiplayer View (show live remote cursors &amp; presence dock)</span>
              </label>

              <div className="flex items-center gap-1 text-[10px] text-studio-muted">
                <Users size={11} />
                <span>
                  {collabPeers.length} {collabPeers.length === 1 ? 'member' : 'members'}
                </span>
              </div>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {collabPeers.map((peer) => (
                <div
                  key={peer.id}
                  className="px-2 py-1 rounded-[5px] bg-[#161922] border border-white/[0.08] flex items-center gap-1.5 text-[10.5px] text-[#E4E8F0]"
                >
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: peer.color }}
                  />
                  <span className="font-medium">{peer.name}</span>
                  {peer.id === collabSelfPeerId && (
                    <span className="text-[9px] font-mono text-[#69CDDC]">(You)</span>
                  )}
                  {peer.isHost && (
                    <span className="text-[8.5px] font-mono uppercase px-1 rounded bg-[#E59A3C]/20 text-[#F2B15B]">
                      Host
                    </span>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>}

      </section>
    </StudioModalShell>
  );
};

export const PluginManagerModal: React.FC = () => {
  const open = useDawStore((s) => s.pluginManagerModalOpen);
  const setOpen = useDawStore((s) => s.setPluginManagerModalOpen);
  const plugins = useDawStore((s) => s.externalPlugins);
  const lastScan = useDawStore((s) => s.lastPluginScanAt);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const tracks = useDawStore((s) => s.tracks);
  const scanPlugins = useDawStore((s) => s.scanExternalPlugins);
  const addExternalPlugin = useDawStore((s) => s.addExternalPlugin);

  const [formatFilter, setFormatFilter] = useState<'ALL' | 'VST3' | 'CLAP'>('ALL');
  const [vendorFilter, setVendorFilter] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const scanning = useDawStore((s) => s.scanningPlugins);
  const skipped = useDawStore((s) => s.skippedPluginModules);
  const folderPaths = useDawStore((s) => s.workspace?.custom_plugin_paths);
  const targetId = useDawStore((s) => s.pluginTargetId);


  if (!open) return null;

  const vendors = Array.from(new Set(plugins.map((p) => p.vendor).filter(Boolean))).sort();
  const filtered = plugins.filter((p) => {
    if (formatFilter !== 'ALL' && p.format !== formatFilter) return false;
    if (vendorFilter !== 'ALL' && p.vendor !== vendorFilter) return false;
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      return (
        p.name.toLowerCase().includes(q) ||
        p.vendor.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q)
      );
    }
    return true;
  });
  const targetTrack =
    tracks.find((t) => t.id === (targetId ?? selectedTrackId) && t.kind !== 'vca') ??
    tracks.find((t) => t.kind === 'master') ??
    tracks[0];

  const handleBrowsePluginFolder = async () => {
    const folder = await engineBridge.pickFolder('Select Custom VST3 / CLAP Folder');
    if (folder) scanPlugins(folder);
  };

  return (
    <StudioModalShell
      open={open}
      onClose={() => setOpen(false)}
      maxWidthClass="max-w-[920px]"
      heightClass="max-h-[88vh]"
      ariaLabel="System VST3 / CLAP Plugin Scanner"
      accent="cyan"
      icon={<Plug size={15} className="text-[#E59A3C]" />}
      title="Plug-in library"
      subtitle="Installed effects and instruments · All projects"
    >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 flex-wrap">
              <div className="flex items-center gap-1 bg-studio-base p-1 rounded border border-studio-line">
                {(['ALL', 'VST3', 'CLAP'] as const).map((f) => (
                  <button
                    key={f}
                    onClick={() => setFormatFilter(f)}
                    className={`px-2.5 py-1 rounded text-[11px] font-semibold transition-colors ${
                      formatFilter === f
                        ? 'bg-[#222631] text-studio-ink'
                        : 'text-[#848A98] hover:text-[#D5DAE4]'
                    }`}
                  >
                    {f}
                  </button>
                ))}
              </div>
              {vendors.length > 0 && (
                <select
                  aria-label="Filter plugins by vendor"
                  value={vendorFilter}
                  onChange={(e) => setVendorFilter(e.target.value)}
                  className="h-8 bg-studio-base border border-studio-line rounded px-2 text-[11px] text-studio-ink outline-none"
                >
                  <option value="ALL">All Vendors ({plugins.length})</option>
                  {vendors.map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </select>
              )}
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search Waves, EQ, Reverb..."
                className="hw-well h-8 w-44 border border-studio-line rounded px-2.5 text-[11px] text-studio-ink placeholder:text-[#5C6270] outline-none"
              />
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[10.5px] font-mono text-[#7C8292]">
                Last scan: {lastScan}
              </span>
              <button
                disabled={scanning} onClick={() => scanPlugins('')}
                className="h-8 px-3 rounded bg-[#21252F] hover:bg-[#2A2F3C] border border-studio-line text-[11px] font-semibold text-studio-ink flex items-center gap-1.5"
              >
                <RefreshCw size={12} className="text-[#38B2C4]" />
                {scanning ? 'Scanning…' : 'Rescan all'}
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-[#17272d] px-4 py-3">
            <strong className="text-sm text-[#c6eeea]" aria-live="polite">{scanning ? 'Scanning plug-in folders…' : `${filtered.length} of ${plugins.length} plug-ins`}</strong>

          </div>

          <div className="max-h-[45vh] overflow-y-auto divide-y divide-white/10 rounded-lg border border-white/10">
            {filtered.length === 0 ? (
              <div className="py-10 text-center text-[#7D8494] border border-dashed border-studio-line rounded">
                No {formatFilter === 'ALL' ? 'VST3 / CLAP' : formatFilter} plugins match your filter.
              </div>
            ) : (
              filtered.map((pl) => (
                <div
                  key={pl.id}
                  className="px-4 py-3 bg-[#131b22] hover:bg-[#1b2932] flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="text-[12px] font-semibold text-studio-ink truncate flex items-center gap-2">
                      {pl.name}
                      <span className="px-1.5 py-0.5 rounded bg-studio-raised font-mono text-[9.5px] text-[#E59A3C]">
                        {pl.format}
                      </span>
                      <span className="text-[10px] font-normal text-[#8E95A4]">
                        {pl.vendor} · {pl.category}
                      </span>
                    </div>
                    <div className="text-[10px] font-mono text-[#7D8494] truncate">
                      {pl.path}
                    </div>
                  </div>
                  <button
                    onClick={() => {
                      if (!targetTrack) return;
                      addExternalPlugin(targetTrack.id, pl);
                      setOpen(false);
                    }}
                    disabled={!targetTrack}
                    className="h-7 px-2.5 rounded bg-[#70d6ce] hover:bg-[#99e8df] text-[#08090E] text-[10.5px] font-bold shrink-0 disabled:opacity-40"
                  >
                    + Insert
                  </button>
                </div>
              ))
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-3">
            <details className="min-w-0 flex-1 text-xs text-[#a6b7c2]">
              <summary className="cursor-pointer">Scan folders</summary>
              <p className="mt-2">System VST3 and CLAP folders</p>
              {folderPaths?.map(path => <p key={path} className="break-all">{path}</p>)}
            </details>
            <button disabled={scanning || !isTauriRuntime()} onClick={handleBrowsePluginFolder}
              className="flex items-center gap-2 rounded border border-white/15 px-3 py-2 text-xs disabled:opacity-40"><FolderOpen size={14}/> Add folder and scan</button>
          </div>
          {skipped.length > 0 && <details className="text-xs text-amber-300">
            <summary className="cursor-pointer">{skipped.length} modules returned no usable plug-ins</summary>
            {skipped.map(path => <p className="break-all" key={path}>{path}</p>)}
          </details>}
    </StudioModalShell>
  );
};

export const MonoBundleModal: React.FC = () => {
  const open = useDawStore((s) => s.bundleModalOpen);
  const setOpen = useDawStore((s) => s.setBundleModalOpen);
  const projectTitle = useDawStore((s) => s.projectTitle);
  const setProjectTitle = useDawStore((s) => s.setProjectTitle);
  const currentBundleDir = useDawStore((s) => s.currentBundleDir);
  const exportMonoBundleJson = useDawStore((s) => s.exportMonoBundleJson);
  const openProjectFile = useDawStore((s) => s.openProjectFile);
  const requestSaveProject = useDawStore((s) => s.requestSaveProject);
  const openSaveModal = useDawStore((s) => s.openSaveModal);
  const setWorkspaceModalOpen = useDawStore((s) => s.setWorkspaceModalOpen);
  const showToast = useDawStore((s) => s.showToast);

  const [loadError, setLoadError] = useState<string | null>(null);

  const [operation, setOperation] = useState<'open' | 'backup' | null>(null);
  useEffect(() => { if (open) setLoadError(null); }, [open]);

  if (!open) return null;

  const bundle = exportMonoBundleJson();

  const handleDownloadJson = async () => {
    const backup = await useDawStore.getState().captureManifestBackup();
    if (!useDawStore.getState().bundleModalOpen) return;
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    try {
      const a = document.createElement('a');
      a.href = url;
      a.download = `${backup.session.title.replace(/[^a-z0-9_-]+/gi, '_')}.mono.json`;
      a.click();
      showToast('Prepared project manifest JSON');
    } finally {
      URL.revokeObjectURL(url);
    }
  };

  const run = async (action: 'open' | 'backup', file?: File) => {
    if (operation) return;
    setOperation(action);
    setLoadError(null);
    try {
      if (action === 'backup') await handleDownloadJson();
      else await openProjectFile(file);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setOperation(null);
    }
  };

  return (
    <StudioModalShell
      open={open}
      onClose={() => setOpen(false)}
      closeDisabled={operation !== null}
      maxWidthClass="max-w-[560px]"
      ariaLabel="Project files"
      accent="amber"
      icon={<FolderArchive size={15} className="text-[#E59A3C]" />}
      title="Project files"
      subtitle="Inspect active session bundle, import manifests, or save portable copies"
    >
      {operation && <p role="status">{operation === 'open' ? 'Opening project…' : 'Preparing JSON backup…'}</p>}
      {loadError && (
        <div role="alert" className="break-words px-3.5 py-2.5 rounded-[7px] bg-[#D64550]/14 border border-[#D64550]/45 text-[#FCA5A5]">
          {loadError}
        </div>
      )}

        <fieldset disabled={operation !== null} className="min-w-0 space-y-4 disabled:opacity-60">
          <label className="flex flex-col gap-1.5">
            <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-studio-muted">
              Session Title
            </span>
            <input
              type="text"
              value={projectTitle}
              onChange={(e) => setProjectTitle(e.target.value)}
              className="h-8 px-2.5 rounded bg-studio-base border border-studio-line text-studio-ink"
            />
          </label>

          <div className="p-3 rounded bg-studio-base border border-studio-line font-mono text-[11px] text-[#9BA1AF] space-y-1">
            <div className="break-all">Bundle Directory: {currentBundleDir ?? 'Unsaved (Scratch Memory)'}</div>
            <div>
              Tracks: {bundle.tracks.length} · Regions: {bundle.regions.length} ·{' '}
              {bundle.session.bpm} BPM ({bundle.session.sampleRate / 1000}kHz/{bundle.session.bitDepth}-bit)
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setWorkspaceModalOpen(true, 'hub');
              }}
              className="h-9 px-3 rounded bg-[#20242E] hover:bg-[#2A2F3C] border border-studio-line text-studio-ink flex items-center justify-center gap-1.5"
            >
              <HardDrive size={14} className="text-[#E59A3C]" />
              Open Workspace Hub
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                void requestSaveProject();
              }}
              className="h-9 px-3 rounded bg-[#182923] hover:bg-[#20382F] border border-[#45C486]/45 text-[#7CE7B2] font-semibold flex items-center justify-center gap-1.5"
            >
              <Save size={14} />
              Save Project
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                openSaveModal('save-as');
              }}
              className="h-9 px-3 rounded bg-[#18242C] hover:bg-[#1F2E38] border border-[#38B2C4]/45 text-[#8AE4F2] font-semibold flex items-center justify-center gap-1.5"
            >
              <Save size={14} />
              Save As...
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                openSaveModal('save-copy');
              }}
              className="h-9 px-3 rounded bg-[#262018] hover:bg-[#31291E] border border-[#E59A3C]/45 text-[#F4C27A] font-semibold flex items-center justify-center gap-1.5"
            >
              <CopyPlus size={14} />
              Save As Copy...
            </button>
            <button
              type="button"
              onClick={() => void run('open')}
              disabled={!isTauriRuntime()}
              className="h-9 px-3 rounded bg-[#1E2129] hover:bg-[#272B35] border border-studio-line text-[#D8DCE6] flex items-center justify-center gap-1.5 disabled:opacity-40"
            >
              <FolderOpen size={14} className="text-[#38B2C4]" />
              Open Folder Bundle...
            </button>
            <label className="relative focus-within:ring-1 focus-within:ring-[#38B2C4] h-9 px-3 rounded bg-[#1E2129] hover:bg-[#272B35] border border-studio-line text-[#D8DCE6] flex items-center justify-center gap-1.5 cursor-pointer">
              <Upload size={14} className="text-[#E59A3C]" />
              Import JSON Manifest
              <input
                type="file"
                aria-label="Import JSON Manifest"
                accept=".json,.mono.json"
                onChange={e => {
                  const file = e.currentTarget.files?.[0];
                  e.currentTarget.value = ''; // A cancelled or repaired backup can be selected again.
                  if (file) void run('open', file);
                }}
                className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
              />
            </label>
          </div>

          <p className="text-[11px] leading-relaxed text-studio-muted">
            JSON backups do not contain audio. Import opens a separate session. For recordings,
            choose the original .mono folder when prompted so MONOLITH can copy the audio.
          </p>
          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="h-8 px-4 rounded-[6px] hw-keycap border border-white/[0.08] text-[#D5DAE4] hover:text-white"
            >
              Close
            </button>
            <button
              type="button"
              onClick={() => void run('backup')}
              className="h-8 px-4 inline-flex items-center gap-1.5 font-bold bg-[#E59A3C] hover:bg-[#EEAA54] text-[#08090E] rounded-[6px] shadow-[inset_0_1px_0_rgba(255,255,255,0.28)] transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              Export JSON Backup
            </button>
          </div>
        </fieldset>
    </StudioModalShell>
  );
};
