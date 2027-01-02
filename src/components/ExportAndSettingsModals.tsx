import { MULTIPLAYER_ENABLED } from '../utils/features';
import { MIDI_INPUT_TIMINGS, type MidiInputTiming } from '../engine/midiInputTiming';
import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Clock,
  Copy,
  CopyPlus,
  Download,
  Eye,
  EyeOff,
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
  Wand2,
} from 'lucide-react';
import { AI_PROVIDER_SPECS, type AiMixProvider } from '../utils/aiMixConfig';
import { STOCK_PLUGIN_CATALOG } from '../data/defaultSession';
import { pluginAccentColor } from '../utils/pluginMetadata';
import { resolveRecentPlugins } from '../utils/recentPlugins';
import { FACTORY_PANELS } from './FactoryPanel';
import { setDiscordDawPresence, useDiscordDawPresence } from '../engine/discordDawPresence';
import { UpdatesPage } from './UpdatesPage';
import { auxFeedbackTrack } from '../engine/auxRouting';
import { engineBridge, isAndroidTauriRuntime, isTauriRuntime } from '../engine/tauriBridge';
import { songExportDefaults } from '../engine/songExport';
import { RECORDING_AUDIO_SETTINGS_LOCK, useDawStore } from '../store/useDawStore';
import type { DitherMode, ExportFormat, ExportProgress, ExportResult, ExportScope } from '../types/daw';
import { computeLatencyMs, STREAMING_LUFS_PRESETS } from '../utils/dawMath';
import { STUDIO_THEMES } from '../utils/themes';
import './studio-utility-dialogs.css';
import { StudioModalShell } from './StudioModalShell';
import './studio-settings.css';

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

  const [advanced, setAdvanced] = useState(false);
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
    const defaults = songExportDefaults();
    setAdvanced(false);
    setScope(defaults.scope);
    setFormat(defaults.format);
    setDither(defaults.dither);
    setNormalizeByScope({ master: defaults.normalizeLoudness, 'track-stems': false, 'bus-stems': false });
    setBaseName(projectTitle || 'Monolith_Mix');
    setExportSr(sampleRate);
    setCancelled(false);
    setErrorMsg(null);
  }, [open, projectTitle, sampleRate]);

  useEffect(() => {
    if (open) setOutputDir(workspace?.bounces_dir || '');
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
    const dest = (!advanced ? workspace?.bounces_dir : outputDir.trim()) || outputDir.trim() || workspace?.bounces_dir || '';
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
      const defaults = songExportDefaults();
      const res = await engineBridge.bounceOffline({
        scope: advanced ? scope : defaults.scope,
        format: advanced ? format : defaults.format,
        dither: advanced ? (is16Bit ? dither : 'none') : defaults.dither,
        sampleRate: exportSr,
        normalizeLoudness: advanced ? normalizeLoudness : defaults.normalizeLoudness,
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
      bodyClassName="studio-tools-body"
      accent="amber"
      icon={<Download size={15} className="text-[#E59A3C]" />}
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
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
            className="studio-tools-button">
            Close
          </button>
          {bouncing ? (
            <button type="button" disabled={!progress || !!stopping || publishing} onClick={() => void cancel()}
              className="studio-tools-button studio-tools-emphasis">
              Cancel bounce
            </button>
          ) : (
            <button type="button" disabled={!isTauriRuntime()} onClick={() => void handleBounce()}
              className="studio-tools-button studio-tools-emphasis">
              {advanced ? 'Start Bounce' : 'Save song'}
            </button>
          )}
        </div>
      }
      subtitle={cleanLogic ? 'Clean playback is on. Export uses the full mix with effects and routing, without the live volume limit.' : advanced ? 'Export your mix or individual tracks as WAV, FLAC, or MP3.' : 'Save a stereo WAV of the song. Advanced export stays one click away.'}
      title={advanced ? 'Export audio' : 'Save song'}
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

        {!advanced && (
          <div className="studio-tools-stack">
            <section className="studio-tools-card">
              <h3 className="studio-tools-heading">Save song</h3>
              <p className="text-[12px] leading-relaxed text-studio-muted">
                Writes one stereo WAV of the mix into {outputDir || workspace?.bounces_dir || 'your bounce folder'}.
              </p>
              <button type="button" className="studio-tools-button" onClick={() => setAdvanced(true)}>Advanced export</button>
            </section>
          </div>
        )}
        <fieldset disabled={bouncing} hidden={!advanced} className="studio-tools-stack">
          {/* Export Scope */}
          <section className="studio-tools-card" aria-labelledby="bounce-scope-heading">
            <h3 id="bounce-scope-heading" className="studio-tools-heading">Bounce scope</h3>
            <div className="studio-tools-grid studio-tools-grid--three">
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
                    className="studio-tools-button studio-tools-choice"
                  >
                    <div className="font-semibold text-[11.5px]">{item.label}</div>
                    <div className="text-[10px] font-mono text-studio-muted">{item.sub}</div>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Format + Sample Rate */}
          <section className="studio-tools-card" aria-labelledby="bounce-render-heading">
            <h3 id="bounce-render-heading" className="studio-tools-heading">Render settings</h3>
            <div className="studio-tools-grid">
            <label className="flex flex-col gap-1.5">
              <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-studio-muted">
                Output Format
              </span>
              <select
                value={format}
                onChange={(e) => setFormat(e.target.value as ExportFormat)}
                className="studio-tools-input"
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
                className="studio-tools-input"
              >
                <option value={44100}>44.1 kHz</option>
                <option value={48000}>48.0 kHz</option>
                <option value={96000}>96.0 kHz</option>
              </select>
            </label>
            </div>
          </section>

          {/* Dither + Normalization */}
          <section className="studio-tools-card" aria-labelledby="bounce-level-heading">
            <h3 id="bounce-level-heading" className="studio-tools-heading">Level and precision</h3>
            <div className="studio-tools-grid">
            <label className="flex flex-col gap-1.5">
              <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-studio-muted">
                16-Bit Dither
              </span>
              <select
                value={is16Bit ? dither : 'none'}
                disabled={!is16Bit}
                onChange={(e) => setDither(e.target.value as DitherMode)}
                className="studio-tools-input"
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
              <div className="studio-tools-meter-pair font-mono text-[11px]">
                <input
                  type="number"
                  aria-label="Target loudness (LUFS)"
                  step={0.5}
                  min={-24}
                  max={-6}
                  disabled={!normalizeLoudness}
                  value={targetLufs}
                  onChange={(e) => setTargetLufs(Number(e.target.value))}
                  className="studio-tools-input"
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
                  className="studio-tools-input"
                />
                <span className="text-[#7C8292]">dBTP</span>
              </div>
            </div>
            </div>
          </section>

          {/* Output Name + Folder */}
          <section className="studio-tools-card" aria-labelledby="bounce-destination-heading">
            <h3 id="bounce-destination-heading" className="studio-tools-heading">Destination</h3>
            <label className="flex flex-col gap-1">
              <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-studio-muted">
                File Prefix
              </span>
              <input
                type="text"
                value={baseName}
                onChange={(e) => setBaseName(e.target.value)}
                className="studio-tools-input font-mono"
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
                  aria-label="Output Directory"
                  value={outputDir}
                  onChange={(e) => setOutputDir(e.target.value)}
                  placeholder="Select output folder..."
                  className="studio-tools-input flex-1 font-mono"
                />
                <button
                  type="button"
                  onClick={handleBrowseOutput}
                  disabled={!isTauriRuntime()}
                  className="studio-tools-button"
                >
                  <FolderOpen size={13} className="text-[#E59A3C]" />
                  Browse...
                </button>
              </div>
            </div>
          </section>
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
  { name: 'Audio', icon: Headphones, description: 'Choose your audio devices, session format, and monitoring setup.' },
  { name: 'MIDI', icon: Plug, description: 'Choose how controllers connect and how incoming notes land on the grid.' },
  { name: 'Appearance', icon: Palette, description: 'Match the studio to your workflow and choose whether RIFF joins you.' },
  { name: 'AI Mixing', icon: Wand2, description: 'Turn on prompt-driven AI track mixing, link your AI provider, and manage backups.' },
  { name: 'Updates', icon: Download, description: 'See what is installed, review release notes, and check for updates.' },
  ...(MULTIPLAYER_ENABLED ? [{ name: 'Collaboration', icon: Users, description: 'Manage invitations, live sessions, and how collaborators appear.' }] : []),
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
  const discordPresence = useDiscordDawPresence();
  const setRiffEnabled = useDawStore(s => s.setRiffEnabled);
  const setThemeMode = useDawStore((s) => s.setThemeMode);
  const setStudioTheme = useDawStore((s) => s.setStudioTheme);
  const aiMixConfig = useDawStore((s) => s.aiMixConfig);
  const aiMixBusy = useDawStore((s) => s.aiMixBusy);
  const aiMixError = useDawStore((s) => s.aiMixError);
  const aiMixConnectionStatus = useDawStore((s) => s.aiMixConnectionStatus);
  const updateAiMixConfig = useDawStore((s) => s.updateAiMixConfig);
  const testAiMixConnection = useDawStore((s) => s.testAiMixConnection);
  const [showAiKey, setShowAiKey] = useState(false);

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
      maxWidthClass="max-w-[880px]"
      heightClass="h-[min(680px,92dvh)]"
      focusOnOpen
      ariaLabel="Studio Settings"
      accent="cyan"
      icon={<Sliders size={16} />}
      title="Studio Settings"
      bodyClassName="studio-preferences"
    >
      <nav className="studio-preferences-nav" aria-label="Settings pages">
        <span className="studio-preferences-nav-title" aria-hidden="true">Categories</span>
        {settingsPages.map(({ name, icon: Icon }) => (
          <button key={name} type="button" aria-current={page === name ? 'page' : undefined}
            onClick={() => setPage(name)}>
            <Icon size={17} aria-hidden="true" /><span>{name}</span>
          </button>
        ))}
      </nav>
      <section key={page} className="studio-preferences-page" aria-labelledby="settings-page-heading" tabIndex={0}>
        <header className="studio-preferences-heading">
          <div>
            <h2 id="settings-page-heading">{page}</h2>
            <p>{settingsPages.find(entry => entry.name === page)?.description}</p>
          </div>
          {(page === 'Audio' || page === 'MIDI') && (
        <button
          type="button"
          onClick={() => void refreshHardware()}
          disabled={midiPortBusy !== null}
          className="studio-preferences-action"
        >
          <RefreshCw size={14} aria-hidden="true" />
          <span>Refresh Hardware</span>
        </button>
          )}
        </header>
      {page === 'Audio' && <>
      <div className="studio-preferences-health" data-active={settings.streamActive}>
        <div className="studio-preferences-health-state">
          <span className="studio-preferences-led" aria-hidden="true" />
          <div>
            <span className="studio-preferences-eyebrow">Engine status</span>
            <strong>{settings.streamActive
              ? (isAndroidTauriRuntime() ? 'Device audio output active' : 'WASAPI Hardware Output Active')
              : 'Offline / Virtual Clock Active (no audio device bound)'}</strong>
          </div>
        </div>
        <span className="studio-preferences-readout">Roundtrip ~{latency.roundTripMs.toFixed(1)} ms</span>
      </div>

      {audioLocked || audioBusy ? <p role="status" id="audio-settings-status" className="studio-preferences-notice">
        {audioLocked ? RECORDING_AUDIO_SETTINGS_LOCK : 'Applying audio device settings…'}
      </p> : null}
      {audioError && <p role="alert" className="studio-preferences-notice studio-preferences-alert">{audioError}</p>}
      <fieldset disabled={audioLocked || audioBusy}
        aria-describedby={audioLocked || audioBusy ? 'audio-settings-status' : undefined}
        className="studio-preferences-fieldset">
        <section className="studio-preferences-card" aria-labelledby="audio-devices-heading">
          <h3 id="audio-devices-heading">Hardware and format</h3>
          <div className="studio-preferences-grid">
            <label className="studio-preferences-field">
              <span className="text-studio-muted">{isAndroidTauriRuntime() ? 'Device audio' : 'Windows Audio Backend'}</span>
              {isAndroidTauriRuntime() ? (
                <p className="studio-preferences-select">Android audio output and microphone</p>
              ) : (
              <select
                value={settings.driver}
                onChange={(e) =>
                  update({ driver: e.target.value as 'WASAPI' | 'WASAPI Shared' })
                }
                className="studio-preferences-select"
              >
                <option value="WASAPI">Windows WASAPI</option>
                <option value="WASAPI Shared">WASAPI Shared Low-Latency</option>
              </select>
              )}
            </label>

            <label className="studio-preferences-field">
              <span className="text-studio-muted">Sample Rate</span>
              <select
                value={settings.sampleRate}
                onChange={(e) =>
                  update({ sampleRate: Number(e.target.value) as 44100 | 48000 | 96000 })
                }
                className="studio-preferences-select"
              >
                <option value={44100}>44,100 Hz</option>
                <option value={48000}>48,000 Hz</option>
                <option value={96000}>96,000 Hz</option>
              </select>
            </label>
          </div>

          <div className="studio-preferences-grid">
            <label className="studio-preferences-field">
              <span className="text-studio-muted">Output Device</span>
              <select
                value={settings.outputDevice}
                onChange={(e) => update({ outputDevice: e.target.value })}
                className="studio-preferences-select"
              >
                <option value="">Windows default</option>
                {outputOptions.map(dev => <option key={dev} value={dev}>{dev}</option>)}
              </select>
            </label>

            <label className="studio-preferences-field">
              <span className="text-studio-muted">Input Device (Mic / Interface)</span>
              <select
                value={settings.inputDevice}
                onChange={(e) => update({ inputDevice: e.target.value })}
                className="studio-preferences-select"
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

        </section>
        <section className="studio-preferences-card" aria-labelledby="audio-monitor-heading">
          <h3 id="audio-monitor-heading">Buffer and monitoring</h3>
          <div className="studio-preferences-grid studio-preferences-monitor">
            <label className="studio-preferences-field">
              <span className="text-studio-muted">Buffer Size (Samples)</span>
              <select
                value={settings.bufferSize}
                onChange={(e) =>
                  update({
                    bufferSize: Number(e.target.value) as 64 | 128 | 256 | 512 | 1024,
                  })
                }
                className="studio-preferences-select"
              >
                {[64, 128, 256, 512, 1024].map((sz) => (
                  <option key={sz} value={sz}>
                    {sz} samples
                  </option>
                ))}
              </select>
            </label>

            <label className="studio-preferences-toggle studio-preferences-monitor-toggle">
              <input
                type="checkbox"
                checked={settings.directMonitoring}
                onChange={(e) => update({ directMonitoring: e.target.checked })}
                className="studio-preferences-check"
              />
              <Headphones size={15} aria-hidden="true" />
              Zero-Latency Direct Input Monitor
            </label>
          </div>
        </section>
      </fieldset>
      </>}
      {page === 'MIDI' && <>
          <section className="studio-preferences-card" aria-labelledby="midi-timing-heading">
            <h3 id="midi-timing-heading">Performance timing</h3>
            <label className="studio-preferences-field">
              MIDI input quantize
              <select
                value={midiInputTiming}
                onChange={e => setMidiInputTiming(e.target.value as MidiInputTiming)}
                disabled={recording}
                aria-describedby="midi-input-timing-help"
                className="studio-preferences-select"
              >
                {Object.entries(MIDI_INPUT_TIMINGS).map(([key, { label }]) =>
                  <option key={key} value={key}>{label}</option>)}
              </select>
            </label>
            <p id="midi-input-timing-help" className="studio-preferences-help">
              {recording ? 'Stop recording to change input timing.' : midiInputTiming === 'played'
                ? 'Keep the timing of your performance. Existing notes stay unchanged.'
                : 'Snap new notes to the grid. Quick repeats stay separate. Existing notes stay unchanged.'}
            </p>
          </section>
          <section className="studio-preferences-card" aria-labelledby="midi-devices-heading">
            <h3 id="midi-devices-heading">Detected MIDI Controllers ({settings.midiInputs.length})</h3>
            {midiPortError && <p role="alert" className="studio-preferences-notice studio-preferences-alert">{midiPortError}</p>}
            {settings.midiInputs.length === 0 ? (
              <div className="studio-preferences-empty">
                No USB/DIN MIDI hardware controllers detected. Connect a keyboard and click{' '}
                <strong>Refresh Hardware</strong>, or play using KeyMatrix Virtual Keyboard.
              </div>
            ) : (
              <div className="studio-preferences-ports">
                {settings.midiInputs.map((port) => (
                  <label
                    key={port.id}
                    className="studio-preferences-toggle"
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
                      className="studio-preferences-check"
                    />
                  </label>
                ))}
              </div>
            )}
          </section>
      </>}
      {page === 'Appearance' && <>
          {discordPresence.supported && (
            <section className="studio-preferences-card" aria-labelledby="studio-discord-daw-heading">
              <h3 id="studio-discord-daw-heading">Discord</h3>
              <label className="studio-preferences-toggle">
                <span>
                  <span className="block text-sm font-semibold">Discord Rich Presence</span>
                  <span className="studio-preferences-help">
                    Show that you’re using MONOLITH when Discord desktop is running, even when you’re working solo.
                    Project names and invite links aren’t shared.
                  </span>
                </span>
                <input type="checkbox" className="studio-preferences-check" aria-label="Discord Rich Presence"
                  checked={discordPresence.enabled}
                  onChange={event => { void setDiscordDawPresence(event.currentTarget.checked); }} />
              </label>
              {discordPresence.error && (
                <div className="studio-preferences-help" role="status">
                  Couldn’t update Discord activity.{' '}
                  <button type="button" className="underline"
                    onClick={() => { void setDiscordDawPresence(discordPresence.enabled); }}>Try again</button>
                </div>
              )}
              {!discordPresence.storageAvailable && (
                <p className="studio-preferences-help" role="status">This preference may not be remembered after restart.</p>
              )}
            </section>
          )}
          <section className="studio-preferences-card" aria-labelledby="studio-companion-heading">
            <h3 id="studio-companion-heading">Studio companion</h3>
            <label className="studio-preferences-toggle">
            <span>
              <span className="block text-sm font-semibold">RIFF mascot</span>
              <span className="studio-preferences-help">Show the animated studio buddy.</span>
            </span>
            <input type="checkbox" className="studio-preferences-check" aria-label="RIFF mascot" checked={riffEnabled === true}
              onChange={event => setRiffEnabled(event.currentTarget.checked)} />
            </label>
          </section>
          <section id="studio-appearance" className="studio-preferences-card" aria-labelledby="studio-theme-heading">
            <div className="studio-preferences-card-heading">
              <h3 id="studio-theme-heading">Appearance &amp; Studio Theme</h3>

              <div
                role="group"
                aria-label="Color Mode"
                className="studio-preferences-mode"
              >
                <button
                  type="button"
                  aria-pressed={themeMode === 'dark'}
                  onClick={() => setThemeMode('dark')}
                  className="studio-preferences-mode-button"
                >
                  <Moon size={14} aria-hidden="true" />
                  <span>Dark Mode</span>
                </button>
                <button
                  type="button"
                  aria-pressed={themeMode === 'light'}
                  onClick={() => setThemeMode('light')}
                  className="studio-preferences-mode-button"
                >
                  <Sun size={14} aria-hidden="true" />
                  <span>Light Mode</span>
                </button>
              </div>
            </div>

            <div className="studio-preferences-grid studio-preferences-themes">
              {STUDIO_THEMES.map((t) => {
                const active = studioTheme === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setStudioTheme(t.id)}
                    className="studio-preferences-theme"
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
                      <div className="studio-preferences-theme-title">
                        <span>{t.name}</span>
                        {active && (
                          <span className="studio-preferences-theme-active" aria-hidden="true">
                            Active
                          </span>
                        )}
                      </div>
                      <div className="studio-preferences-help">{t.tagline}</div>
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
      </>}
      {page === 'AI Mixing' && (() => {
        const providerSpec = AI_PROVIDER_SPECS[aiMixConfig.provider];
        return (
          <>
            <section
              className="studio-preferences-health"
              data-active={aiMixConfig.enabled}
            >
              <div className="studio-preferences-health-state">
                <span className="studio-preferences-led" aria-hidden="true" />
                <div>
                  <strong>{aiMixConfig.enabled ? 'AI Mixing enabled' : 'AI Mixing turned off'}</strong>
                  <span className="studio-preferences-help">
                    {aiMixConfig.enabled
                      ? `Linked to ${providerSpec.label} (${aiMixConfig.model || providerSpec.defaultModel})`
                      : 'Enable AI Mixing to prompt mix chains and run instant A/B compare on any track.'}
                  </span>
                </div>
              </div>
              <button
                type="button"
                data-testid="ai-mix-test-link-btn"
                disabled={aiMixBusy || !aiMixConfig.enabled}
                onClick={() => void testAiMixConnection()}
                className="studio-preferences-action"
              >
                <Link2 size={14} />
                <span>{aiMixBusy ? 'Testing…' : 'Test Link'}</span>
              </button>
            </section>

            <section className="studio-preferences-card">
              <h3>Feature &amp; Safety</h3>
              <label className="studio-preferences-toggle">
                <div>
                  <span>Turn on Mixing with AI</span>
                  <span className="studio-preferences-help">
                    Adds the AI Mix console tab to the bottom dock and quick-mix controls in Track Inspector.
                  </span>
                </div>
                <input
                  type="checkbox"
                  aria-label="Turn on Mixing with AI"
                  data-testid="ai-mix-enable-toggle"
                  className="studio-preferences-check"
                  checked={aiMixConfig.enabled}
                  onChange={(e) => updateAiMixConfig({ enabled: e.target.checked })}
                />
              </label>

              <label className="studio-preferences-toggle">
                <div>
                  <span>Keep muted (Original) backup track</span>
                  <span className="studio-preferences-help">
                    Automatically duplicates the untouched track and vocal clips into a muted backup track before applying AI edits.
                  </span>
                </div>
                <input
                  type="checkbox"
                  aria-label="Keep muted original backup track"
                  data-testid="ai-mix-backup-toggle"
                  className="studio-preferences-check"
                  checked={aiMixConfig.keepOriginalBackupTrack}
                  onChange={(e) => updateAiMixConfig({ keepOriginalBackupTrack: e.target.checked })}
                />
              </label>
            </section>

            <section className="studio-preferences-card">
              <h3>Link Your AI Provider</h3>
              <div className="studio-preferences-grid">
                <label className="studio-preferences-field">
                  <span>Provider</span>
                  <select
                    aria-label="AI Provider"
                    data-testid="ai-mix-provider-select"
                    value={aiMixConfig.provider}
                    onChange={(e) => {
                      const provider = e.target.value as AiMixProvider;
                      const nextSpec = AI_PROVIDER_SPECS[provider];
                      updateAiMixConfig({
                        provider,
                        model: nextSpec.defaultModel,
                        customEndpoint:
                          provider === 'ollama' || provider === 'custom'
                            ? aiMixConfig.customEndpoint || nextSpec.defaultEndpoint
                            : '',
                      });
                    }}
                    className="studio-preferences-select"
                  >
                    {(Object.keys(AI_PROVIDER_SPECS) as AiMixProvider[]).map((key) => (
                      <option key={key} value={key}>
                        {AI_PROVIDER_SPECS[key].label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="studio-preferences-field">
                  <span>Model</span>
                  <input
                    type="text"
                    aria-label="AI Model"
                    data-testid="ai-mix-model-input"
                    value={aiMixConfig.model}
                    placeholder={providerSpec.defaultModel}
                    disabled={aiMixConfig.provider === 'builtin'}
                    onChange={(e) => updateAiMixConfig({ model: e.target.value })}
                    className="studio-preferences-select font-mono"
                  />
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {providerSpec.quickModels.map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => updateAiMixConfig({ model: m })}
                    className={`studio-preferences-mode-button text-[11px] font-mono ${
                      aiMixConfig.model === m ? 'border-[var(--pref-accent)] text-white' : ''
                    }`}
                  >
                    {m}
                  </button>
                ))}
              </div>

              {providerSpec.requiresKey && (
                <label className="studio-preferences-field">
                  <span>API Key (stored locally on this machine only)</span>
                  <div className="flex items-center gap-2">
                    <input
                      type={showAiKey ? 'text' : 'password'}
                      aria-label="AI Provider API Key"
                      data-testid="ai-mix-apikey-input"
                      autoComplete="off"
                      spellCheck={false}
                      value={aiMixConfig.apiKey}
                      placeholder="Paste your provider API key…"
                      onChange={(e) => updateAiMixConfig({ apiKey: e.target.value })}
                      className="studio-preferences-select font-mono flex-1"
                    />
                    <button
                      type="button"
                      aria-label={showAiKey ? 'Hide API key' : 'Show API key'}
                      onClick={() => setShowAiKey((v) => !v)}
                      className="studio-preferences-action shrink-0"
                    >
                      {showAiKey ? <EyeOff size={14} /> : <Eye size={14} />}
                      <span>{showAiKey ? 'Hide' : 'Show'}</span>
                    </button>
                  </div>
                </label>
              )}

              {(aiMixConfig.provider === 'ollama' || aiMixConfig.provider === 'custom') && (
                <label className="studio-preferences-field">
                  <span>Endpoint URL</span>
                  <input
                    type="url"
                    aria-label="AI Endpoint URL"
                    data-testid="ai-mix-endpoint-input"
                    value={aiMixConfig.customEndpoint}
                    placeholder={providerSpec.defaultEndpoint}
                    onChange={(e) => updateAiMixConfig({ customEndpoint: e.target.value })}
                    className="studio-preferences-select font-mono"
                  />
                </label>
              )}

              <span className="studio-preferences-help">
                {providerSpec.hint} Keys stay inside browser/app local storage and are never written into `.mono` project files.
              </span>

              {aiMixConnectionStatus && (
                <div className="studio-preferences-notice flex items-center gap-2" data-testid="ai-mix-link-status">
                  <CheckCircle2 size={14} className="text-[#45C486] shrink-0" />
                  <span>{aiMixConnectionStatus}</span>
                </div>
              )}

              {aiMixError && (
                <div className="studio-preferences-notice studio-preferences-alert" data-testid="ai-mix-link-error">
                  {aiMixError}
                </div>
              )}
            </section>
          </>
        );
      })()}
      {page === 'Updates' && <UpdatesPage />}
      {/* Invite to Session — Real-Time Multiplayer Collaboration */}
      {MULTIPLAYER_ENABLED && page === 'Collaboration' && <div
        data-testid="invite-session-section"
        className="studio-preferences-card"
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
  const recentEntries = useDawStore((s) => s.recentPlugins);
  const lastScan = useDawStore((s) => s.lastPluginScanAt);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const tracks = useDawStore((s) => s.tracks);
  const scanPlugins = useDawStore((s) => s.scanExternalPlugins);
  const addStockPlugin = useDawStore((s) => s.addStockPlugin);
  const addExternalPlugin = useDawStore((s) => s.addExternalPlugin);
  const clearRecentPlugins = useDawStore((s) => s.clearRecentPlugins);

  const [sourceScope, setSourceScope] = useState<'ALL' | 'STOCK' | 'EXTERNAL'>('ALL');
  const [formatFilter, setFormatFilter] = useState<'ALL' | 'VST3' | 'CLAP'>('ALL');
  const [vendorFilter, setVendorFilter] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [overrideTargetTrackId, setOverrideTargetTrackId] = useState<string | null>(null);
  const scanning = useDawStore((s) => s.scanningPlugins);
  const skipped = useDawStore((s) => s.skippedPluginModules);
  const folderPaths = useDawStore((s) => s.workspace?.custom_plugin_paths);
  const targetId = useDawStore((s) => s.pluginTargetId);

  useEffect(() => {
    if (open) setOverrideTargetTrackId(null);
  }, [open, targetId]);

  if (!open) return null;

  const insertableTracks = tracks.filter((t) => t.kind !== 'vca');
  const targetTrack =
    insertableTracks.find((t) => t.id === (overrideTargetTrackId ?? targetId ?? selectedTrackId)) ??
    insertableTracks.find((t) => t.kind === 'master') ??
    insertableTracks[0];

  const vendors = Array.from(new Set(plugins.map((p) => p.vendor).filter(Boolean))).sort();
  const q = searchQuery.trim().toLowerCase();
  const recentResolved = resolveRecentPlugins(recentEntries, plugins);

  const filteredStock =
    sourceScope === 'EXTERNAL'
      ? []
      : STOCK_PLUGIN_CATALOG.filter((item) => {
          if (!q) return true;
          return (
            item.name.toLowerCase().includes(q) ||
            item.category.toLowerCase().includes(q) ||
            item.summary.toLowerCase().includes(q)
          );
        });

  const filteredExternal =
    sourceScope === 'STOCK'
      ? []
      : plugins.filter((p) => {
          if (formatFilter !== 'ALL' && p.format !== formatFilter) return false;
          if (vendorFilter !== 'ALL' && p.vendor !== vendorFilter) return false;
          if (q) {
            return (
              p.name.toLowerCase().includes(q) ||
              p.vendor.toLowerCase().includes(q) ||
              p.category.toLowerCase().includes(q)
            );
          }
          return true;
        });

  const handleBrowsePluginFolder = async () => {
    const folder = await engineBridge.pickFolder('Select Custom VST3 / CLAP Folder');
    if (folder) scanPlugins(folder);
  };

  return (
    <StudioModalShell
      open={open}
      onClose={() => setOpen(false)}
      maxWidthClass="max-w-[960px]"
      heightClass="max-h-[90vh]"
      ariaLabel="System VST3 / CLAP & Stock Plugin Library"
      bodyClassName="studio-tools-body"
      accent="cyan"
      icon={<Plug size={15} className="text-[#E59A3C]" />}
      title="Plug-in library"
      subtitle={`Monolith DSP + VST3 / CLAP · Target: ${targetTrack?.name ?? 'Track'}`}
    >
          <section className="studio-tools-card" aria-labelledby="plugin-discovery-heading">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 id="plugin-discovery-heading" className="studio-tools-heading">Browse &amp; scan plug-ins</h3>
              {insertableTracks.length > 0 && targetTrack && (
                <label className="flex items-center gap-1.5 text-[11px] text-studio-muted">
                  <span>Insert onto:</span>
                  <select
                    aria-label="Target track for plug-in insertion"
                    value={targetTrack.id}
                    onChange={(e) => setOverrideTargetTrackId(e.target.value)}
                    className="studio-tools-input"
                  >
                    {insertableTracks.map((trk) => (
                      <option key={trk.id} value={trk.id}>
                        {trk.index + 1}. {trk.name} ({trk.inserts.length} FX)
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 mt-2">
            <div className="flex items-center gap-1.5 flex-wrap">
              <div role="group" aria-label="Plug-in source" className="studio-tools-segment">
                {(
                  [
                    ['ALL', 'All Plug-ins'],
                    ['STOCK', 'Monolith DSP'],
                    ['EXTERNAL', 'VST3 / CLAP'],
                  ] as const
                ).map(([val, lbl]) => (
                  <button
                    key={val}
                    onClick={() => setSourceScope(val)}
                    type="button"
                    aria-pressed={sourceScope === val}
                    className="studio-tools-button"
                  >
                    {lbl}
                  </button>
                ))}
              </div>
              {sourceScope !== 'STOCK' && (
                <div role="group" aria-label="Plug-in format" className="studio-tools-segment">
                  {(['ALL', 'VST3', 'CLAP'] as const).map((f) => (
                    <button
                      key={f}
                      onClick={() => setFormatFilter(f)}
                      type="button"
                      aria-pressed={formatFilter === f}
                      className="studio-tools-button"
                    >
                      {f}
                    </button>
                  ))}
                </div>
              )}
              {sourceScope !== 'STOCK' && vendors.length > 0 && (
                <select
                  aria-label="Filter plugins by vendor"
                  value={vendorFilter}
                  onChange={(e) => setVendorFilter(e.target.value)}
                  className="studio-tools-input"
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
                type="search"
                aria-label="Search plug-ins"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search Waves, EQ, Reverb..."
                className="studio-tools-input w-48"
              />
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-mono text-studio-muted">
                Last scan: {lastScan}
              </span>
              <button
                disabled={scanning} onClick={() => scanPlugins('')}
                className="studio-tools-button studio-tools-emphasis"
              >
                <RefreshCw size={12} className="text-[#38B2C4]" />
                {scanning ? 'Scanning…' : 'Rescan all'}
              </button>
            </div>
            </div>
          </section>

          {recentResolved.length > 0 && (
            <section className="studio-tools-card" aria-labelledby="plugin-recent-heading">
              <div className="flex items-center justify-between gap-2 mb-2">
                <h3 id="plugin-recent-heading" className="studio-tools-heading flex items-center gap-1.5 text-[#F2B15B]">
                  <Clock size={13} />
                  <span>Recently used (Last {recentResolved.length})</span>
                </h3>
                <button
                  type="button"
                  onClick={clearRecentPlugins}
                  className="text-[11px] text-studio-muted hover:text-white transition-colors"
                >
                  Clear history
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2">
                {recentResolved.slice(0, 6).map((item) =>
                  item.type === 'stock' ? (
                    <button
                      key={item.key}
                      type="button"
                      disabled={!targetTrack}
                      onClick={() => {
                        if (!targetTrack) return;
                        addStockPlugin(targetTrack.id, item.stock.kind);
                        setOpen(false);
                      }}
                      className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-[6px] bg-studio-base hover:bg-studio-raised border border-white/[0.08] text-left transition-colors"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className="w-2 h-5 rounded-full shrink-0"
                          style={{ backgroundColor: pluginAccentColor(item.stock.kind) }}
                        />
                        <div className="min-w-0">
                          <div className="text-[11.5px] font-semibold text-studio-ink truncate">
                            {item.stock.name}
                          </div>
                          <div className="text-[10px] text-studio-muted truncate">
                            Monolith · {item.stock.category}
                          </div>
                        </div>
                      </div>
                      <span className="text-[10px] font-mono text-[#7ADCE9] shrink-0">+ Add</span>
                    </button>
                  ) : (
                    <button
                      key={item.key}
                      type="button"
                      disabled={!targetTrack}
                      onClick={() => {
                        if (!targetTrack) return;
                        addExternalPlugin(targetTrack.id, item.external);
                        setOpen(false);
                      }}
                      className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-[6px] bg-[#1A1721] hover:bg-[#231F2D] border border-[#E59A3C]/25 text-left transition-colors"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <Plug size={13} className="text-[#E59A3C] shrink-0" />
                        <div className="min-w-0">
                          <div className="text-[11.5px] font-semibold text-studio-ink truncate">
                            {item.external.name}
                          </div>
                          <div className="text-[10px] text-[#F2B15B] truncate">
                            {item.external.format} · {item.external.vendor}
                          </div>
                        </div>
                      </div>
                      <span className="text-[10px] font-mono text-[#F2B15B] shrink-0">+ Add</span>
                    </button>
                  ),
                )}
              </div>
            </section>
          )}

          <section className="studio-tools-card" aria-labelledby="plugin-catalog-heading">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 id="plugin-catalog-heading" className="studio-tools-heading">All plug-ins</h3>
              <span className="text-studio-muted" aria-live="polite">
                {scanning
                  ? 'Scanning plug-in folders…'
                  : `${filteredStock.length} Monolith DSP · ${filteredExternal.length} VST3 / CLAP`}
              </span>
            </div>
            <div className="studio-tools-list">
            {filteredStock.length === 0 && filteredExternal.length === 0 ? (
              <div className="px-3 py-8 text-center text-studio-muted">
                No {formatFilter === 'ALL' ? 'stock or VST3 / CLAP' : formatFilter} plugins match your filter.
              </div>
            ) : (
              <>
                {filteredStock.map((item) => {
                  const accent = pluginAccentColor(item.kind);
                  const model = FACTORY_PANELS[item.kind]?.[0] ?? 'DSP';
                  return (
                    <div key={item.kind} className="studio-tools-list-row">
                      <div className="min-w-0 flex items-center gap-2.5">
                        <span
                          className="w-1.5 h-6 rounded-full shrink-0"
                          style={{ backgroundColor: accent }}
                        />
                        <div className="min-w-0">
                          <div className="text-[12px] font-semibold text-studio-ink flex flex-wrap items-baseline gap-x-2 gap-y-1">
                            <span>{item.name}</span>
                            <span className="px-1.5 py-0.5 rounded bg-studio-raised font-mono text-[9.5px] text-[#7ADCE9]">
                              {model}
                            </span>
                            <span className="text-[11px] font-normal text-studio-muted">
                              Monolith DSP · {item.category}
                            </span>
                          </div>
                          <div className="text-[11px] text-studio-muted truncate">
                            {item.summary}
                          </div>
                        </div>
                      </div>
                      <button
                        onClick={() => {
                          if (!targetTrack) return;
                          addStockPlugin(targetTrack.id, item.kind);
                          setOpen(false);
                        }}
                        disabled={!targetTrack}
                        className="studio-tools-button studio-tools-emphasis shrink-0"
                      >
                        + Insert
                      </button>
                    </div>
                  );
                })}
                {filteredExternal.map((pl) => (
                  <div
                    key={pl.id}
                    className="studio-tools-list-row"
                  >
                    <div className="min-w-0">
                      <div className="text-[12px] font-semibold text-studio-ink flex flex-wrap items-baseline gap-x-2 gap-y-1 break-words">
                        <span className="min-w-0 break-words">{pl.name}</span>
                        <span className="px-1.5 py-0.5 rounded bg-studio-raised font-mono text-[9.5px] text-[#E59A3C]">
                          {pl.format}
                        </span>
                        <span className="text-[11px] font-normal text-studio-muted">
                          {pl.vendor} · {pl.category}
                        </span>
                      </div>
                      <div className="text-[11px] font-mono text-studio-muted truncate">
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
                      className="studio-tools-button studio-tools-emphasis shrink-0"
                    >
                      + Insert
                    </button>
                  </div>
                ))}
              </>
            )}
            </div>
          </section>

          <div className="studio-tools-card flex flex-wrap items-center justify-between gap-3">
            <details className="min-w-0 flex-1 text-xs text-studio-muted">
              <summary className="cursor-pointer">Scan folders</summary>
              <p className="mt-2">System VST3 and CLAP folders</p>
              {folderPaths?.map(path => <p key={path} className="break-all">{path}</p>)}
            </details>
            <button disabled={scanning || !isTauriRuntime()} onClick={handleBrowsePluginFolder}
              className="studio-tools-button"><FolderOpen size={14}/> Add folder and scan</button>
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
      bodyClassName="studio-tools-body"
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

        <fieldset disabled={operation !== null} className="studio-tools-stack disabled:opacity-60">
          <section className="studio-tools-card" aria-labelledby="bundle-session-heading">
            <h3 id="bundle-session-heading" className="studio-tools-heading">Active session</h3>
          <label className="flex flex-col gap-1.5">
            <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-studio-muted">
              Session Title
            </span>
            <input
              type="text"
              value={projectTitle}
              onChange={(e) => setProjectTitle(e.target.value)}
              className="studio-tools-input"
            />
          </label>

          <div className="studio-tools-readout font-mono text-[11px] text-studio-muted space-y-1">
            <div className="break-all">Bundle Directory: {currentBundleDir ?? 'Unsaved (Scratch Memory)'}</div>
            <div>
              Tracks: {bundle.tracks.length} · Regions: {bundle.regions.length} ·{' '}
              {bundle.session.bpm} BPM ({bundle.session.sampleRate / 1000}kHz/{bundle.session.bitDepth}-bit)
            </div>
          </div>
          </section>

          <section className="studio-tools-card" aria-labelledby="bundle-actions-heading">
            <h3 id="bundle-actions-heading" className="studio-tools-heading">Save or open a session</h3>
            <div className="studio-tools-grid">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setWorkspaceModalOpen(true, 'hub');
              }}
              className="studio-tools-button"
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
              className="studio-tools-button"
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
              className="studio-tools-button"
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
              className="studio-tools-button"
            >
              <CopyPlus size={14} />
              Save As Copy...
            </button>
            <button
              type="button"
              onClick={() => void run('open')}
              disabled={!isTauriRuntime()}
              className="studio-tools-button"
            >
              <FolderOpen size={14} className="text-[#38B2C4]" />
              Open Folder Bundle...
            </button>
            <label className="studio-tools-button relative cursor-pointer">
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

          </section>

          <section className="studio-tools-card" aria-labelledby="bundle-backup-heading">
            <h3 id="bundle-backup-heading" className="studio-tools-heading">Manifest backup</h3>
          <p className="text-[11px] leading-relaxed text-studio-muted">
            JSON backups do not contain audio. Import opens a separate session. For recordings,
            choose the original .mono folder when prompted so MONOLITH can copy the audio.
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="studio-tools-button"
            >
              Close
            </button>
            <button
              type="button"
              onClick={() => void run('backup')}
              className="studio-tools-button studio-tools-emphasis"
            >
              <Download className="w-3.5 h-3.5" />
              Export JSON Backup
            </button>
          </div>
          </section>
        </fieldset>
    </StudioModalShell>
  );
};
