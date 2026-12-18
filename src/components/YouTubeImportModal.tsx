import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Clock,
  DownloadCloud,
  FileAudio,
  FolderOpen,
  Info,
  Radio,
  RefreshCw,
  Tag,
  Terminal,
  User,
  Wifi,
  Youtube,
} from 'lucide-react';
import { engineBridge, isTauriRuntime } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import type { SourceBeatMetadata, YouTubeTaskProgress, YouTubeVideoInfo } from '../types/daw';
import { buildWaveformSvgPath } from '../utils/waveformRenderer';
import { StudioModalShell } from './StudioModalShell';
import './studio-audio-workflow.css';

interface LogEntry {
  id: number;
  time: string;
  stage: string;
  text: string;
}

function formatDurationClock(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const total = Math.round(sec);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${mins}:${rem.toString().padStart(2, '0')}`;
}

export const YouTubeImportModal: React.FC = () => {
  const open = useDawStore((s) => s.youtubeModalOpen);
  const setOpen = useDawStore((s) => s.setYoutubeModalOpen);
  const addImportedYouTubeBeat = useDawStore((s) => s.addImportedYouTubeBeat);
  const importLocalAudioToTrack = useDawStore((s) => s.importLocalAudioToTrack);
  const ensureWorkingBundleDir = useDawStore((s) => s.ensureWorkingBundleDir);
  const ytTools = useDawStore((s) => s.ytTools);
  const refreshYtTools = useDawStore((s) => s.refreshYtTools);
  const installYtTools = useDawStore((s) => s.installYtTools);
  const showToast = useDawStore((s) => s.showToast);

  const [tab, setTab] = useState<'local' | 'youtube'>('local');
  const [urlInput, setUrlInput] = useState('');
  const [status, setStatus] = useState<
    'idle' | 'installing' | 'checking-info' | 'fetching' | 'ready' | 'error'
  >('idle');
  const [progressPct, setProgressPct] = useState(0);
  const [progressStage, setProgressStage] = useState('');
  const [statusText, setStatusText] = useState('');
  const [statusDetail, setStatusDetail] = useState('');
  const [videoInfo, setVideoInfo] = useState<YouTubeVideoInfo | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [result, setResult] = useState<SourceBeatMetadata | null>(null);
  const [syncTempo, setSyncTempo] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const logContainerRef = useRef<HTMLDivElement>(null);
  const logIdRef = useRef(0);

  const appendLog = (stage: string, text: string) => {
    const now = new Date();
    const stamp = now.toTimeString().slice(0, 8);
    setLogs((prev) => {
      const last = prev[prev.length - 1];
      if (last && last.stage === stage && last.text === text) {
        return prev;
      }
      logIdRef.current += 1;
      return [...prev.slice(-39), { id: logIdRef.current, time: stamp, stage, text }];
    });
  };

  useEffect(() => {
    if (logContainerRef.current) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
    }
  }, [logs]);

  useEffect(() => {
    if (open) {
      void refreshYtTools();
      setErrorMsg(null);
    }
  }, [open, refreshYtTools]);

  if (!open) return null;

  const handleProgressEvent = (evt: YouTubeTaskProgress) => {
    setProgressStage(evt.stage);
    setProgressPct(Math.max(0, Math.min(100, evt.percent)));
    setStatusText(evt.message);
    setStatusDetail(evt.detail);
    if (evt.video_info) {
      setVideoInfo(evt.video_info);
    }
    const line = evt.detail ? `${evt.message} — ${evt.detail}` : evt.message;
    appendLog(evt.stage, line);
  };

  const handleInstallTools = async () => {
    setStatus('installing');
    setProgressStage('tools');
    setProgressPct(4);
    setStatusText('Downloading yt-dlp.exe & ffmpeg.exe directly inside Monolith...');
    setStatusDetail('Zero external terminal or PowerShell windows will be opened.');
    setErrorMsg(null);
    appendLog('tools', 'Starting silent in-app setup for yt-dlp & ffmpeg');
    try {
      await installYtTools(handleProgressEvent);
      setProgressPct(100);
      setStatus('idle');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatus('error');
      setErrorMsg(msg);
      appendLog('error', msg);
    }
  };

  const handleLookupInfo = async () => {
    const cleanUrl = urlInput.trim();
    if (!cleanUrl) {
      setErrorMsg('Paste a valid YouTube video URL.');
      return;
    }
    setErrorMsg(null);
    setResult(null);
    setStatus('checking-info');
    setProgressStage('info');
    setProgressPct(25);
    setStatusText('Querying track metadata from YouTube quietly in background...');
    setStatusDetail('');
    appendLog('info', `Inspecting ${cleanUrl}`);

    try {
      const info = await engineBridge.fetchYouTubeInfo(cleanUrl);
      setVideoInfo(info);
      setProgressPct(100);
      setStatus('idle');
      setStatusText(`Loaded metadata: ${info.title}`);
      setStatusDetail(`${info.channel} · ${formatDurationClock(info.duration_seconds)}`);
      appendLog('info', `Found "${info.title}" by ${info.channel} (${formatDurationClock(info.duration_seconds)})`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatus('error');
      setErrorMsg(msg);
      appendLog('error', msg);
    }
  };

  const handleFetchYouTube = async () => {
    const cleanUrl = urlInput.trim();
    if (!cleanUrl) {
      setErrorMsg('Paste a valid YouTube video URL.');
      return;
    }
    setErrorMsg(null);
    setResult(null);
    setStatus('fetching');
    setProgressStage('init');
    setProgressPct(3);
    setStatusText('Preparing in-app audio pipeline...');
    setStatusDetail('All downloading and conversion runs natively inside Monolith.');
    appendLog('pipeline', `Importing beat from ${cleanUrl}`);

    try {
      const bundleDir = await ensureWorkingBundleDir();
      if (!bundleDir) {
        setStatus('idle');
        showToast('Set your Projects Folder first before importing audio.');
        return;
      }
      const meta = await engineBridge.importYouTubeBeat(cleanUrl, bundleDir, handleProgressEvent);
      setResult(meta);
      setProgressPct(100);
      setStatus('ready');
      setStatusText('24-bit / 48kHz WAV & BPM analysis complete.');
      setStatusDetail(`${meta.detectedBpm.toFixed(1)} BPM · ${meta.wavRelativePath}`);
      appendLog('done', `Saved ${meta.wavRelativePath} (${meta.detectedBpm.toFixed(1)} BPM)`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatus('error');
      setErrorMsg(msg);
      appendLog('error', msg);
    }
  };

  const handleLocalImport = async () => {
    try {
      await importLocalAudioToTrack();
      setOpen(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCommitYouTube = () => {
    if (!result) return;
    addImportedYouTubeBeat(result, syncTempo);
    setResult(null);
    setVideoInfo(null);
    setUrlInput('');
    setStatus('idle');
    setLogs([]);
    setProgressPct(0);
  };

  const toolsReady = Boolean(ytTools?.yt_dlp_found && ytTools?.ffmpeg_found);
  const busy = status === 'installing' || status === 'checking-info' || status === 'fetching';
  const resultPeaks = result?.peaks && result.peaks.length > 0 ? result.peaks : [];

  return (
    <StudioModalShell
      open={open}
      onClose={() => setOpen(false)}
      closeDisabled={busy}
      maxWidthClass="max-w-[700px]"
      heightClass="max-h-[90vh]"
      ariaLabel="Import audio"
      accent={tab === 'local' ? 'cyan' : 'amber'}
      icon={
        tab === 'local' ? (
          <FileAudio size={15} className="text-[#38B2C4]" />
        ) : (
          <Youtube size={15} className="text-[#E59A3C]" />
        )
      }
      title="Import audio"
      subtitle="Choose local audio files or import a beat from a link."
      bodyClassName="studio-audio-flow flex-1 min-h-0 flex flex-col overflow-hidden"
    >
      {/* Mode Tabs */}
      <div className="studio-audio-flow-modes" role="group" aria-label="Audio source">
        <button
          type="button"
          onClick={() => {
            setTab('local');
            setErrorMsg(null);
          }}
          aria-pressed={tab === 'local'}
          className="studio-audio-flow-mode"
        >
          <FolderOpen size={13} className="text-[#38B2C4]" />
          <span>Local Audio File (100% Offline)</span>
        </button>
        <button
          type="button"
          onClick={() => {
            setTab('youtube');
            setErrorMsg(null);
          }}
          aria-pressed={tab === 'youtube'}
          className="studio-audio-flow-mode"
        >
          <Wifi size={13} className="text-[#E59A3C]" />
          <span>YouTube URL (Online)</span>
        </button>
      </div>

      <div className="studio-audio-flow-scroll flex-1 min-h-0 overflow-y-auto">
          {errorMsg && (
            <div className="studio-audio-flow-error" role="alert">
              {errorMsg}
            </div>
          )}

          {tab === 'local' ? (
            <div className="space-y-4">
              <section className="studio-audio-flow-card space-y-2" aria-label="Import from device">
                <span className="studio-audio-flow-eyebrow">Offline · Local files</span>
                <h2>Bring audio into your session</h2>
                <p className="text-[12px] text-[#949AA8] leading-relaxed">
                  Supports <span className="font-mono text-[#D8DCE6]">.wav</span>,{' '}
                  <span className="font-mono text-[#D8DCE6]">.mp3</span>,{' '}
                  <span className="font-mono text-[#D8DCE6]">.flac</span>,{' '}
                  <span className="font-mono text-[#D8DCE6]">.ogg</span>,{' '}
                  <span className="font-mono text-[#D8DCE6]">.aac</span>, and{' '}
                  <span className="font-mono text-[#D8DCE6]">.m4a</span> completely offline using
                  MONOLITH&apos;s built-in Rust decoder and sample-rate converter. Automatically computes
                  waveform peaks, onset transients, BPM, and EBU R128 loudness.
                </p>
              </section>
              <div className="studio-audio-flow-actions">
                <button
                  onClick={() => setOpen(false)}
                  className="studio-audio-flow-button"
                >
                  Cancel
                </button>
                <button
                  onClick={handleLocalImport}
                  disabled={!isTauriRuntime()}
                  className="studio-audio-flow-button studio-audio-flow-primary"
                >
                  <FileAudio size={14} />
                  Browse Local Audio File...
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Embedded In-App Tool Status & Installer (Zero CMD/PowerShell popups) */}
              <div className="studio-audio-flow-card space-y-2.5">
                <div className="studio-audio-flow-card-heading">
                  <div className="min-w-0">
                    <div className="text-[11.5px] font-semibold text-studio-ink flex items-center gap-1.5">
                      {toolsReady ? (
                        <>
                          <CheckCircle2 size={13} className="text-[#45C486]" />
                          In-App Downloader Engine Ready (yt-dlp + ffmpeg)
                        </>
                      ) : (
                        <>
                          <DownloadCloud size={13} className="text-[#E59A3C]" />
                          In-App Downloader Components Missing
                        </>
                      )}
                    </div>
                    <div className="text-[10.5px] font-mono text-[#7C8292] truncate mt-0.5">
                      Bin folder: {ytTools?.bin_dir || '%LOCALAPPDATA%\\Monolith\\bin'}
                    </div>
                  </div>
                  <button
                    onClick={handleInstallTools}
                    disabled={busy || !isTauriRuntime()}
                    className="studio-audio-flow-button"
                  >
                    {toolsReady ? <RefreshCw size={12} /> : <DownloadCloud size={13} />}
                    {status === 'installing'
                      ? 'Installing...'
                      : toolsReady
                        ? 'Update Tools'
                        : 'Install Tools in App'}
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2 text-[10.5px] font-mono">
                  <div className="studio-audio-flow-chip">
                    <span className="text-studio-muted">yt-dlp.exe</span>
                    <span className={ytTools?.yt_dlp_found ? 'text-[#45C486]' : 'text-[#E59A3C]'}>
                      {ytTools?.yt_dlp_found ? 'Installed' : 'Required'}
                    </span>
                  </div>
                  <div className="studio-audio-flow-chip">
                    <span className="text-studio-muted">ffmpeg.exe</span>
                    <span className={ytTools?.ffmpeg_found ? 'text-[#45C486]' : 'text-[#E59A3C]'}>
                      {ytTools?.ffmpeg_found ? 'Installed' : 'Required'}
                    </span>
                  </div>
                </div>
              </div>

              {/* URL + Inspect Info + Import Actions */}
              <div>
                <label htmlFor="studio-youtube-url" className="studio-audio-flow-eyebrow block mb-1.5">
                  YouTube Video URL
                </label>
                <div className="studio-audio-flow-url">
                  <input
                    id="studio-youtube-url" type="url"
                    value={urlInput}
                    disabled={busy}
                    onChange={(e) => {
                      setUrlInput(e.target.value);
                      setErrorMsg(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !busy && urlInput.trim()) {
                        void handleLookupInfo();
                      }
                    }}
                    placeholder="https://www.youtube.com/watch?v=..."
                    className="studio-audio-flow-input"
                  />
                  <button
                    type="button"
                    onClick={handleLookupInfo}
                    disabled={busy || !urlInput.trim() || !isTauriRuntime()}
                    className="studio-audio-flow-button"
                  >
                    <Info size={13} className="text-[#38B2C4]" />
                    {status === 'checking-info' ? 'Loading Info...' : 'Get Info'}
                  </button>
                  <button
                    type="button"
                    onClick={handleFetchYouTube}
                    disabled={busy || !urlInput.trim() || !isTauriRuntime()}
                    className="studio-audio-flow-button studio-audio-flow-primary"
                  >
                    {status === 'fetching' ? 'Downloading...' : 'Import WAV'}
                  </button>
                </div>
              </div>

              {/* Live In-App Video Metadata Card */}
              {videoInfo && (
                <div className="studio-audio-flow-card space-y-2.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-semibold text-studio-ink truncate">
                        {videoInfo.title}
                      </div>
                      <div className="flex flex-wrap items-center gap-3 mt-1 text-[10.5px] text-[#9BA1B0]">
                        <span className="inline-flex items-center gap-1">
                          <User size={11} className="text-[#38B2C4]" />
                          {videoInfo.channel}
                        </span>
                        <span className="inline-flex items-center gap-1 font-mono">
                          <Clock size={11} className="text-[#E59A3C]" />
                          {formatDurationClock(videoInfo.duration_seconds)}
                        </span>
                        {videoInfo.upload_date && (
                          <span className="font-mono text-[#7C8292]">{videoInfo.upload_date}</span>
                        )}
                      </div>
                    </div>
                    <span className="px-2 py-0.5 rounded bg-studio-raised font-mono text-[10px] text-[#38B2C4] shrink-0">
                      {videoInfo.format_note || 'AUDIO'}
                    </span>
                  </div>
                </div>
              )}

              {/* Embedded Progress Bar + Silent Activity Log */}
              {(busy || logs.length > 0) && (
                <div className="studio-audio-flow-card space-y-2.5">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2 min-w-0">
                      <Radio
                        size={12}
                        className={busy ? 'text-[#E59A3C] shrink-0' : 'text-[#45C486] shrink-0'}
                      />
                      <span className="text-[11.5px] font-semibold text-studio-ink truncate">
                        {statusText || 'Pipeline telemetry ready'}
                      </span>
                    </div>
                    <span className="text-[11px] font-mono font-bold text-[#38B2C4] shrink-0">
                      {Math.round(progressPct)}%
                    </span>
                  </div>

                  <div className="studio-audio-flow-meter" role="progressbar" aria-label="Audio import progress"
                    aria-valuenow={Math.round(Math.max(0, Math.min(100, progressPct)))}>
                    <div
                      className="studio-audio-flow-meter-fill"
                      style={{ width: `${Math.max(0, Math.min(100, progressPct))}%` }}
                    />
                  </div>

                  {statusDetail && (
                    <div className="text-[10.5px] font-mono text-studio-muted truncate">
                      {statusDetail}
                    </div>
                  )}

                  {logs.length > 0 && (
                    <div
                      ref={logContainerRef}
                      className="mt-1 max-h-28 overflow-y-auto rounded bg-[#08090C] border border-[#1E222B] p-2 space-y-1 font-mono text-[10px]"
                    >
                      <div className="flex items-center gap-1.5 text-[#677082] pb-1 border-b border-[#1A1E26]">
                        <Terminal size={10} />
                        <span>
                          In-App Pipeline Output ({progressStage || 'idle'})
                        </span>
                      </div>
                      {logs.map((entry) => (
                        <div key={entry.id} className="text-[#AEB5C4] leading-snug break-words">
                          <span className="text-[#5C6475]">[{entry.time}]</span>{' '}
                          <span className="text-[#E59A3C]">{entry.stage}</span>{' '}
                          <span>{entry.text}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {result && (
                <div className="studio-audio-flow-card space-y-2.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-[13px] font-semibold text-studio-ink truncate">
                        {result.videoTitle}
                      </div>
                      <div className="text-[11px] text-studio-muted">
                        {result.channelName} · {result.durationSeconds.toFixed(1)}s · 24-bit/
                        {result.sampleRate / 1000}kHz WAV
                      </div>
                    </div>
                    <div className="flex flex-col items-end gap-1 shrink-0">
                      <div className="px-2 py-0.5 rounded bg-studio-raised font-mono text-[11.5px] font-bold text-[#E59A3C]">
                        {result.detectedBpm.toFixed(1)} BPM
                      </div>
                      <div className="text-[9.5px] font-mono text-studio-muted">
                        0.5x {result.halfTimeBpm.toFixed(1)} · 2x {result.doubleTimeBpm.toFixed(1)}
                      </div>
                    </div>
                  </div>

                  {resultPeaks.length > 0 && (
                    <div className="h-12 px-2.5 py-1 rounded-[7px] hw-well border border-white/[0.07]">
                      <svg viewBox="0 0 360 36" preserveAspectRatio="none" className="w-full h-full">
                        <path
                          d={buildWaveformSvgPath(resultPeaks, 360, 36)}
                          fill="#E59A3C"
                          fillOpacity={0.34}
                          stroke="#F2B15B"
                          strokeWidth={0.9}
                        />
                      </svg>
                    </div>
                  )}

                  <div className="flex items-center gap-2 text-[10.5px] font-mono text-studio-muted">
                    <Tag size={12} className="text-[#38B2C4] shrink-0" />
                    <span className="truncate">
                      {result.wavRelativePath} (BWF + ID3v2 tags embedded ·{' '}
                      {Math.round(result.confidence * 100)}% BPM confidence)
                    </span>
                  </div>

                  <label className="flex items-center gap-2 text-[11.5px] text-[#D8DCE6] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={syncTempo}
                      onChange={(e) => setSyncTempo(e.target.checked)}
                      className="accent-[#E59A3C]"
                    />
                    Sync project BPM to {result.detectedBpm.toFixed(1)} BPM on insert
                  </label>

                  <div className="flex justify-end gap-2">
                    <button
                      onClick={() => {
                        setResult(null);
                        setStatus('idle');
                      }}
                      className="studio-audio-flow-button"
                    >
                      Discard
                    </button>
                    <button
                      onClick={handleCommitYouTube}
                      className="studio-audio-flow-button studio-audio-flow-primary"
                    >
                      Add Beat to Session
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
    </StudioModalShell>
  );
};

export const FindBpmModal: React.FC = () => {
  const bpmModal = useDawStore((s) => s.bpmModal);
  const setMultiplier = useDawStore((s) => s.setBpmModalMultiplier);
  const applyBpm = useDawStore((s) => s.applyBpmModalToProject);
  const applyKey = useDawStore((s) => s.applyKeyModalToProject);
  const applyBoth = useDawStore((s) => s.applyBpmAndKeyModalToProject);
  const close = useDawStore((s) => s.closeBpmModal);
  const [useAltKey, setUseAltKey] = useState(false);

  useEffect(() => {
    if (bpmModal.open) setUseAltKey(false);
  }, [bpmModal.open, bpmModal.regionId]);

  if (!bpmModal.open) return null;

  const candidates: Array<{ mult: 0.5 | 1 | 2; label: string; bpm: number }> = [
    { mult: 0.5, label: 'Half-Time (0.5x)', bpm: bpmModal.halfTimeBpm },
    { mult: 1, label: 'Detected Primary (1x)', bpm: bpmModal.detectedBpm },
    { mult: 2, label: 'Double-Time (2x)', bpm: bpmModal.doubleTimeBpm },
  ];

  return (
    <StudioModalShell
      open={bpmModal.open}
      onClose={close}
      maxWidthClass="max-w-[520px]"
      ariaLabel="BPM & Key Finder"
      accent="amber"
      icon={<Activity size={15} className="text-[#E59A3C]" />}
      title="BPM & Key Finder"
      bodyClassName="studio-audio-flow studio-audio-flow-scroll overflow-y-auto"
      subtitle="Analyze the tempo and key of an audio file."
      footer={
        <>
          <button
            type="button"
            onClick={close}
            className="studio-audio-flow-button"
          >
            Cancel
          </button>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={applyBpm}
              className="studio-audio-flow-button"
            >
              Sync Tempo
            </button>
            <button
              type="button"
              onClick={() => applyKey(useAltKey)}
              className="studio-audio-flow-button"
            >
              Sync Key
            </button>
            <button
              type="button"
              onClick={() => applyBoth(useAltKey)}
              className="studio-audio-flow-button studio-audio-flow-primary"
            >
              Sync BPM &amp; Key
            </button>
          </div>
        </>
      }
    >
      <div>
        <div className="text-[13.5px] font-semibold text-studio-ink truncate">
          {bpmModal.regionName}
        </div>
        <div className="text-[11px] font-mono text-[#8E96A8] mt-0.5">
          Tempo confidence {Math.round(bpmModal.confidence * 100)}% · Key confidence{' '}
          {Math.round(bpmModal.keyConfidence * 100)}% · {bpmModal.onsetCount} transients
        </div>
      </div>

      <div className="studio-audio-flow-card space-y-2">
        <h2>Tempo Candidates (BPM)</h2>
        <div className="studio-audio-flow-tempos">
          {candidates.map((c) => {
            const active = bpmModal.selectedMultiplier === c.mult;
            return (
              <button
                key={c.mult}
                type="button"
                onClick={() => setMultiplier(c.mult)}
                aria-pressed={active}
                className="studio-audio-flow-option flex flex-col items-center"
              >
                <span className="studio-audio-flow-eyebrow">
                  {c.label}
                </span>
                <span className="text-[16px] font-mono font-bold mt-0.5 tabular-nums text-studio-ink">
                  {c.bpm.toFixed(1)}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="studio-audio-flow-card space-y-2">
        <h2>Detected Musical Key</h2>
        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            onClick={() => setUseAltKey(false)}
            aria-pressed={!useAltKey}
            className="studio-audio-flow-option flex flex-wrap items-center justify-between gap-1"
          >
            <span className="studio-audio-flow-eyebrow">Primary</span>
            <span className="text-[14px] font-mono font-bold text-studio-ink">
              {bpmModal.detectedKeyRoot} {bpmModal.detectedKeyScale}
            </span>
          </button>
          <button
            type="button"
            onClick={() => setUseAltKey(true)}
            aria-pressed={useAltKey}
            className="studio-audio-flow-option flex flex-wrap items-center justify-between gap-1"
          >
            <span className="studio-audio-flow-eyebrow">
              Relative / Alt
            </span>
            <span className="text-[13.5px] font-mono font-semibold text-studio-ink">
              {bpmModal.altKeyRoot} {bpmModal.altKeyScale}
            </span>
          </button>
        </div>
      </div>
    </StudioModalShell>
  );
};
