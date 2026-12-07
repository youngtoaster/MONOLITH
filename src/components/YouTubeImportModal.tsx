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
  X,
  Youtube,
} from 'lucide-react';
import { engineBridge, isTauriRuntime } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import type { SourceBeatMetadata, YouTubeTaskProgress, YouTubeVideoInfo } from '../types/daw';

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
  const resultPeaks = result?.peaks && result.peaks.length > 0 ? result.peaks.slice(0, 72) : [];

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-[680px] max-h-[90vh] bg-[#131417] border border-[#2C303A] rounded-lg shadow-2xl overflow-hidden flex flex-col">
        {/* Header */}
        <div className="h-12 px-5 bg-[#181A1F] border-b border-[#252830] flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            {tab === 'local' ? (
              <FileAudio size={15} className="text-[#38B2C4]" />
            ) : (
              <Youtube size={15} className="text-[#E59A3C]" />
            )}
            <span className="text-[12px] font-bold tracking-[0.08em] uppercase text-[#F1F2F4]">
              Audio &amp; Beat Importer
            </span>
          </div>
          <button
            onClick={() => setOpen(false)}
            className="w-7 h-7 rounded flex items-center justify-center text-[#8B91A0] hover:text-[#F1F2F4] hover:bg-[#23262E]"
          >
            <X size={15} />
          </button>
        </div>

        {/* Mode Tabs */}
        <div className="px-5 pt-3.5 border-b border-[#242730] bg-[#14161A] flex gap-2">
          <button
            onClick={() => {
              setTab('local');
              setErrorMsg(null);
            }}
            className={`px-3.5 py-2 text-[11.5px] font-semibold border-b-2 transition-colors flex items-center gap-1.5 ${
              tab === 'local'
                ? 'border-[#38B2C4] text-[#F1F2F4]'
                : 'border-transparent text-[#858B99] hover:text-[#C8CDD8]'
            }`}
          >
            <FolderOpen size={13} className="text-[#38B2C4]" />
            Local Audio File (100% Offline)
          </button>
          <button
            onClick={() => {
              setTab('youtube');
              setErrorMsg(null);
            }}
            className={`px-3.5 py-2 text-[11.5px] font-semibold border-b-2 transition-colors flex items-center gap-1.5 ${
              tab === 'youtube'
                ? 'border-[#E59A3C] text-[#F1F2F4]'
                : 'border-transparent text-[#858B99] hover:text-[#C8CDD8]'
            }`}
          >
            <Wifi size={13} className="text-[#E59A3C]" />
            YouTube URL (Online)
          </button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto">
          {errorMsg && (
            <div className="px-3 py-2.5 rounded bg-[#E04F5F]/12 border border-[#E04F5F]/40 text-[#F48B96] text-[12px]">
              {errorMsg}
            </div>
          )}

          {tab === 'local' ? (
            <div className="space-y-4">
              <div className="p-4 rounded bg-[#0E1014] border border-[#252830] space-y-2">
                <div className="text-[13px] font-semibold text-[#F1F2F4]">
                  Decode &amp; Copy Any Local Audio File into Your Session
                </div>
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
              </div>
              <div className="flex justify-end gap-2">
                <button
                  onClick={() => setOpen(false)}
                  className="h-9 px-3.5 rounded bg-[#1E2129] hover:bg-[#272B35] text-[12px] text-[#C8CCD6]"
                >
                  Cancel
                </button>
                <button
                  onClick={handleLocalImport}
                  disabled={!isTauriRuntime()}
                  className="h-9 px-4 rounded bg-[#38B2C4] hover:bg-[#4CC3D4] text-[#0C0C0E] text-[12px] font-bold flex items-center gap-2 disabled:opacity-40"
                >
                  <FileAudio size={14} />
                  Browse Local Audio File...
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Embedded In-App Tool Status & Installer (Zero CMD/PowerShell popups) */}
              <div className="p-3.5 rounded bg-[#0E1014] border border-[#252830] space-y-2.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[11.5px] font-semibold text-[#F1F2F4] flex items-center gap-1.5">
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
                    className={`h-8 px-3 rounded border text-[11px] font-semibold flex items-center gap-1.5 shrink-0 disabled:opacity-45 ${
                      toolsReady
                        ? 'bg-[#1D2028] hover:bg-[#252935] border-[#313644] text-[#C8CDD8]'
                        : 'bg-[#232732] hover:bg-[#2C3140] border-[#E59A3C]/45 text-[#F2B15B]'
                    }`}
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
                  <div className="px-2.5 py-1.5 rounded bg-[#14171D] border border-[#232630] flex items-center justify-between">
                    <span className="text-[#8B91A0]">yt-dlp.exe</span>
                    <span className={ytTools?.yt_dlp_found ? 'text-[#45C486]' : 'text-[#E59A3C]'}>
                      {ytTools?.yt_dlp_found ? 'Installed' : 'Required'}
                    </span>
                  </div>
                  <div className="px-2.5 py-1.5 rounded bg-[#14171D] border border-[#232630] flex items-center justify-between">
                    <span className="text-[#8B91A0]">ffmpeg.exe</span>
                    <span className={ytTools?.ffmpeg_found ? 'text-[#45C486]' : 'text-[#E59A3C]'}>
                      {ytTools?.ffmpeg_found ? 'Installed' : 'Required'}
                    </span>
                  </div>
                </div>
              </div>

              {/* URL + Inspect Info + Import Actions */}
              <div>
                <label className="block text-[10.5px] font-semibold uppercase tracking-[0.08em] text-[#8B91A0] mb-1.5">
                  YouTube Video URL
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="url"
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
                    className="flex-1 h-9 px-3 rounded bg-[#0E1014] border border-[#2C303A] text-[12px] font-mono text-[#F1F2F4] focus:outline-none focus:border-[#E59A3C] disabled:opacity-50"
                  />
                  <button
                    type="button"
                    onClick={handleLookupInfo}
                    disabled={busy || !urlInput.trim() || !isTauriRuntime()}
                    className="h-9 px-3 rounded bg-[#23262E] hover:bg-[#2C303A] border border-[#323743] text-[11.5px] font-semibold text-[#E2E6EE] flex items-center gap-1.5 whitespace-nowrap disabled:opacity-45"
                  >
                    <Info size={13} className="text-[#38B2C4]" />
                    {status === 'checking-info' ? 'Loading Info...' : 'Get Info'}
                  </button>
                  <button
                    type="button"
                    onClick={handleFetchYouTube}
                    disabled={busy || !urlInput.trim() || !isTauriRuntime()}
                    className="h-9 px-4 rounded bg-[#E59A3C] hover:bg-[#EEAC54] text-[#0C0C0E] text-[12px] font-bold whitespace-nowrap disabled:opacity-45"
                  >
                    {status === 'fetching' ? 'Downloading...' : 'Import WAV'}
                  </button>
                </div>
              </div>

              {/* Live In-App Video Metadata Card */}
              {videoInfo && (
                <div className="p-3 rounded bg-[#161920] border border-[#2A2E39] space-y-1.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-semibold text-[#F1F2F4] truncate">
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
                    <span className="px-2 py-0.5 rounded bg-[#232732] font-mono text-[10px] text-[#38B2C4] shrink-0">
                      {videoInfo.format_note || 'AUDIO'}
                    </span>
                  </div>
                </div>
              )}

              {/* Embedded Progress Bar + Silent Activity Log */}
              {(busy || logs.length > 0) && (
                <div className="p-3 rounded bg-[#0C0E12] border border-[#242832] space-y-2.5">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2 min-w-0">
                      <Radio
                        size={12}
                        className={busy ? 'text-[#E59A3C] shrink-0' : 'text-[#45C486] shrink-0'}
                      />
                      <span className="text-[11.5px] font-semibold text-[#F1F2F4] truncate">
                        {statusText || 'Pipeline telemetry ready'}
                      </span>
                    </div>
                    <span className="text-[11px] font-mono font-bold text-[#38B2C4] shrink-0">
                      {Math.round(progressPct)}%
                    </span>
                  </div>

                  <div className="h-1.5 w-full rounded-full bg-[#1C2029] overflow-hidden">
                    <div
                      className="h-full bg-[#38B2C4] transition-all duration-150"
                      style={{ width: `${Math.max(0, Math.min(100, progressPct))}%` }}
                    />
                  </div>

                  {statusDetail && (
                    <div className="text-[10.5px] font-mono text-[#8B91A0] truncate">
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
                <div className="p-3.5 rounded bg-[#161920] border border-[#323746] space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-[13px] font-semibold text-[#F1F2F4] truncate">
                        {result.videoTitle}
                      </div>
                      <div className="text-[11px] text-[#8E93A0]">
                        {result.channelName} · {result.durationSeconds.toFixed(1)}s · 24-bit/
                        {result.sampleRate / 1000}kHz WAV
                      </div>
                    </div>
                    <div className="flex flex-col items-end gap-1 shrink-0">
                      <div className="px-2 py-0.5 rounded bg-[#232732] font-mono text-[11.5px] font-bold text-[#E59A3C]">
                        {result.detectedBpm.toFixed(1)} BPM
                      </div>
                      <div className="text-[9.5px] font-mono text-[#8B91A0]">
                        0.5x {result.halfTimeBpm.toFixed(1)} · 2x {result.doubleTimeBpm.toFixed(1)}
                      </div>
                    </div>
                  </div>

                  {resultPeaks.length > 0 && (
                    <div className="h-9 px-2 rounded bg-[#0B0D11] border border-[#232630] flex items-center gap-[2px]">
                      {resultPeaks.map((amp, idx) => (
                        <div
                          key={idx}
                          className="flex-1 bg-[#E59A3C]/85 rounded-xs"
                          style={{ height: `${Math.max(10, Math.round(amp * 100))}%` }}
                        />
                      ))}
                    </div>
                  )}

                  <div className="flex items-center gap-2 text-[10.5px] font-mono text-[#8B91A0]">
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
                      className="h-8 px-3 rounded bg-[#20232B] hover:bg-[#292D38] text-[11.5px] text-[#C8CDD8]"
                    >
                      Discard
                    </button>
                    <button
                      onClick={handleCommitYouTube}
                      className="h-8 px-4 rounded bg-[#E59A3C] hover:bg-[#EEAC54] text-[#0C0C0E] text-[11.5px] font-bold"
                    >
                      Add Beat to Session
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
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
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-[500px] bg-[#131417] border border-[#2C303A] rounded-lg shadow-2xl overflow-hidden">
        <div className="h-11 px-4 bg-[#181A1F] border-b border-[#252830] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Activity size={14} className="text-[#E59A3C]" />
            <span className="text-[11.5px] font-bold tracking-[0.08em] uppercase text-[#F1F2F4]">
              BPM &amp; Key Finder (Real PCM Analysis)
            </span>
          </div>
          <button
            onClick={close}
            className="w-6 h-6 rounded flex items-center justify-center text-[#8B91A0] hover:text-[#F1F2F4]"
          >
            <X size={14} />
          </button>
        </div>

        <div className="p-4 space-y-4">
          <div>
            <div className="text-[12.5px] font-semibold text-[#F1F2F4] truncate">
              {bpmModal.regionName}
            </div>
            <div className="text-[11px] font-mono text-[#8B91A0] mt-0.5">
              Tempo confidence: {Math.round(bpmModal.confidence * 100)}% · Key confidence:{' '}
              {Math.round(bpmModal.keyConfidence * 100)}% · {bpmModal.onsetCount} transients
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="text-[10px] font-bold uppercase tracking-[0.08em] text-[#7E8494]">
              Tempo Candidates (BPM)
            </div>
            <div className="grid grid-cols-3 gap-2">
              {candidates.map((c) => {
                const active = bpmModal.selectedMultiplier === c.mult;
                return (
                  <button
                    key={c.mult}
                    onClick={() => setMultiplier(c.mult)}
                    className={`py-2 px-2 rounded border flex flex-col items-center transition-colors ${
                      active
                        ? 'bg-[#21252F] border-[#E59A3C] text-[#F1F2F4]'
                        : 'bg-[#0E1014] border-[#262932] text-[#9BA1AF] hover:border-[#373C4A]'
                    }`}
                  >
                    <span className="text-[9.5px] uppercase tracking-wide text-[#7E8494]">
                      {c.label}
                    </span>
                    <span className="text-[15px] font-mono font-bold mt-0.5">
                      {c.bpm.toFixed(1)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="text-[10px] font-bold uppercase tracking-[0.08em] text-[#7E8494]">
              Musical Key (Krumhansl Chromagram)
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setUseAltKey(false)}
                className={`py-2 px-3 rounded border flex items-center justify-between transition-colors ${
                  !useAltKey
                    ? 'bg-[#192329] border-[#38B2C4] text-[#F1F2F4]'
                    : 'bg-[#0E1014] border-[#262932] text-[#9BA1AF] hover:border-[#373C4A]'
                }`}
              >
                <span className="text-[9.5px] uppercase tracking-wide text-[#7E8494]">
                  Primary Key
                </span>
                <span className="text-[14px] font-mono font-bold text-[#69CDDC]">
                  {bpmModal.detectedKeyRoot} {bpmModal.detectedKeyScale}
                </span>
              </button>
              <button
                type="button"
                onClick={() => setUseAltKey(true)}
                className={`py-2 px-3 rounded border flex items-center justify-between transition-colors ${
                  useAltKey
                    ? 'bg-[#192329] border-[#38B2C4] text-[#F1F2F4]'
                    : 'bg-[#0E1014] border-[#262932] text-[#9BA1AF] hover:border-[#373C4A]'
                }`}
              >
                <span className="text-[9.5px] uppercase tracking-wide text-[#7E8494]">
                  Relative / Alt
                </span>
                <span className="text-[13px] font-mono font-semibold text-[#D8DCE6]">
                  {bpmModal.altKeyRoot} {bpmModal.altKeyScale}
                </span>
              </button>
            </div>
          </div>

          <div className="flex flex-wrap justify-end gap-2 pt-1">
            <button
              onClick={close}
              className="h-8 px-3 rounded bg-[#1E2129] hover:bg-[#272B35] text-[11.5px] text-[#C8CCD6]"
            >
              Cancel
            </button>
            <button
              onClick={applyBpm}
              className="h-8 px-3 rounded bg-[#23262F] hover:bg-[#2D313D] border border-[#E59A3C]/45 text-[#F2B15B] text-[11.5px] font-semibold"
            >
              Sync Tempo Only
            </button>
            <button
              onClick={() => applyKey(useAltKey)}
              className="h-8 px-3 rounded bg-[#19262C] hover:bg-[#20313A] border border-[#38B2C4]/45 text-[#69CDDC] text-[11.5px] font-semibold"
            >
              Sync Key Only
            </button>
            <button
              onClick={() => applyBoth(useAltKey)}
              className="h-8 px-4 rounded bg-[#E59A3C] hover:bg-[#EEAC54] text-[#0C0C0E] text-[11.5px] font-bold"
            >
              Sync BPM &amp; Key
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
