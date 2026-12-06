import React, { useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  DownloadCloud,
  FileAudio,
  FolderOpen,
  Tag,
  Wifi,
  X,
  Youtube,
} from 'lucide-react';
import { engineBridge, isTauriRuntime } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import type { SourceBeatMetadata } from '../types/daw';

export const YouTubeImportModal: React.FC = () => {
  const open = useDawStore((s) => s.youtubeModalOpen);
  const setOpen = useDawStore((s) => s.setYoutubeModalOpen);
  const addImportedYouTubeBeat = useDawStore((s) => s.addImportedYouTubeBeat);
  const importLocalAudioToTrack = useDawStore((s) => s.importLocalAudioToTrack);
  const currentBundleDir = useDawStore((s) => s.currentBundleDir);
  const workspace = useDawStore((s) => s.workspace);
  const projectTitle = useDawStore((s) => s.projectTitle);
  const setWorkspaceModalOpen = useDawStore((s) => s.setWorkspaceModalOpen);
  const ytTools = useDawStore((s) => s.ytTools);
  const refreshYtTools = useDawStore((s) => s.refreshYtTools);
  const installYtTools = useDawStore((s) => s.installYtTools);
  const showToast = useDawStore((s) => s.showToast);

  const [tab, setTab] = useState<'local' | 'youtube'>('local');
  const [urlInput, setUrlInput] = useState('');
  const [status, setStatus] = useState<'idle' | 'installing' | 'fetching' | 'ready' | 'error'>('idle');
  const [statusText, setStatusText] = useState('');
  const [result, setResult] = useState<SourceBeatMetadata | null>(null);
  const [syncTempo, setSyncTempo] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      void refreshYtTools();
      setErrorMsg(null);
    }
  }, [open, refreshYtTools]);

  if (!open) return null;

  const ensureBundleDir = async (): Promise<string | null> => {
    if (currentBundleDir) return currentBundleDir;
    const ws = workspace ?? (await engineBridge.getWorkspaceStatus());
    if (!ws.projects_root) {
      setOpen(false);
      setWorkspaceModalOpen(true, 'setup');
      showToast('Set your Projects Folder first before importing audio.');
      return null;
    }
    const created = await engineBridge.createProject(null, projectTitle || 'Untitled Session');
    useDawStore.setState({ currentBundleDir: created.bundle_dir });
    await useDawStore.getState().refreshWorkspaceStatus();
    return created.bundle_dir;
  };

  const handleInstallTools = async () => {
    setStatus('installing');
    setStatusText('Downloading yt-dlp.exe & ffmpeg.exe from official GitHub releases...');
    setErrorMsg(null);
    try {
      await installYtTools();
      setStatus('idle');
      setStatusText('');
    } catch (err) {
      setStatus('error');
      setErrorMsg(err instanceof Error ? err.message : String(err));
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
    setStatusText('Fetching audio via yt-dlp -> transcoding 24-bit/48kHz WAV -> measuring BPM...');

    try {
      const bundleDir = await ensureBundleDir();
      if (!bundleDir) {
        setStatus('idle');
        return;
      }
      const meta = await engineBridge.importYouTubeBeat(cleanUrl, bundleDir);
      setResult(meta);
      setStatus('ready');
      setStatusText('');
    } catch (err) {
      setStatus('error');
      setStatusText('');
      setErrorMsg(err instanceof Error ? err.message : String(err));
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
    setUrlInput('');
    setStatus('idle');
  };

  const toolsReady = Boolean(ytTools?.yt_dlp_found && ytTools?.ffmpeg_found);

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-[620px] bg-[#131417] border border-[#2C303A] rounded-lg shadow-2xl overflow-hidden flex flex-col">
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

        <div className="p-5 space-y-4">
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
              {/* yt-dlp & ffmpeg real readiness banner */}
              <div className="p-3 rounded bg-[#0E1014] border border-[#252830] flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[11.5px] font-semibold text-[#F1F2F4] flex items-center gap-1.5">
                    {toolsReady ? (
                      <>
                        <CheckCircle2 size={13} className="text-[#45C486]" />
                        yt-dlp &amp; ffmpeg Ready
                      </>
                    ) : (
                      <>
                        <DownloadCloud size={13} className="text-[#E59A3C]" />
                        Optional Online Dependency Check
                      </>
                    )}
                  </div>
                  <div className="text-[10.5px] font-mono text-[#7C8292] truncate mt-0.5">
                    yt-dlp: {ytTools?.yt_dlp_found ? 'Installed' : 'Not installed'} · ffmpeg:{' '}
                    {ytTools?.ffmpeg_found ? 'Installed' : 'Not installed'}
                  </div>
                </div>
                {!toolsReady && (
                  <button
                    onClick={handleInstallTools}
                    disabled={status === 'installing' || !isTauriRuntime()}
                    className="h-8 px-3 rounded bg-[#232732] hover:bg-[#2C3140] border border-[#E59A3C]/45 text-[11px] font-semibold text-[#F2B15B] flex items-center gap-1.5 shrink-0 disabled:opacity-45"
                  >
                    <DownloadCloud size={13} />
                    {status === 'installing' ? 'Downloading...' : 'Install yt-dlp + ffmpeg'}
                  </button>
                )}
              </div>

              <div>
                <label className="block text-[10.5px] font-semibold uppercase tracking-[0.08em] text-[#8B91A0] mb-1.5">
                  YouTube Video URL
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="url"
                    value={urlInput}
                    onChange={(e) => setUrlInput(e.target.value)}
                    placeholder="https://www.youtube.com/watch?v=..."
                    className="flex-1 h-9 px-3 rounded bg-[#0E1014] border border-[#2C303A] text-[12px] font-mono text-[#F1F2F4] focus:outline-none focus:border-[#E59A3C]"
                  />
                  <button
                    onClick={handleFetchYouTube}
                    disabled={status === 'fetching' || status === 'installing' || !isTauriRuntime()}
                    className="h-9 px-4 rounded bg-[#E59A3C] hover:bg-[#EEAC54] text-[#0C0C0E] text-[12px] font-bold whitespace-nowrap disabled:opacity-45"
                  >
                    {status === 'fetching' ? 'Importing...' : 'Fetch Audio'}
                  </button>
                </div>
              </div>

              {(status === 'installing' || status === 'fetching') && statusText && (
                <div className="px-3 py-2 rounded bg-[#181B22] border border-[#2A2F3C] text-[11.5px] font-mono text-[#C8CDD8]">
                  {statusText}
                </div>
              )}

              {result && (
                <div className="p-3.5 rounded bg-[#161920] border border-[#323746] space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="text-[13px] font-semibold text-[#F1F2F4]">
                        {result.videoTitle}
                      </div>
                      <div className="text-[11px] text-[#8E93A0]">
                        {result.channelName} · {result.durationSeconds.toFixed(1)}s · 24-bit/{result.sampleRate / 1000}kHz WAV
                      </div>
                    </div>
                    <div className="px-2 py-1 rounded bg-[#232732] font-mono text-[11.5px] font-bold text-[#E59A3C]">
                      {result.detectedBpm.toFixed(1)} BPM
                    </div>
                  </div>

                  <div className="flex items-center gap-2 text-[10.5px] font-mono text-[#8B91A0]">
                    <Tag size={12} className="text-[#38B2C4]" />
                    <span className="truncate">
                      Saved to bundle: {result.wavRelativePath} (BWF + ID3 metadata embedded)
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
  const apply = useDawStore((s) => s.applyBpmModalToProject);
  const close = useDawStore((s) => s.closeBpmModal);

  if (!bpmModal.open) return null;

  const candidates: Array<{ mult: 0.5 | 1 | 2; label: string; bpm: number }> = [
    { mult: 0.5, label: 'Half-Time (0.5x)', bpm: bpmModal.halfTimeBpm },
    { mult: 1, label: 'Detected Primary (1x)', bpm: bpmModal.detectedBpm },
    { mult: 2, label: 'Double-Time (2x)', bpm: bpmModal.doubleTimeBpm },
  ];

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-[460px] bg-[#131417] border border-[#2C303A] rounded-lg shadow-2xl overflow-hidden">
        <div className="h-11 px-4 bg-[#181A1F] border-b border-[#252830] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Activity size={14} className="text-[#E59A3C]" />
            <span className="text-[11.5px] font-bold tracking-[0.08em] uppercase text-[#F1F2F4]">
              Transient BPM Analyzer
            </span>
          </div>
          <button
            onClick={close}
            className="w-6 h-6 rounded flex items-center justify-center text-[#8B91A0] hover:text-[#F1F2F4]"
          >
            <X size={14} />
          </button>
        </div>

        <div className="p-4 space-y-3.5">
          <div>
            <div className="text-[12.5px] font-semibold text-[#F1F2F4] truncate">
              {bpmModal.regionName}
            </div>
            <div className="text-[11px] font-mono text-[#8B91A0] mt-0.5">
              Confidence: {Math.round(bpmModal.confidence * 100)}% · {bpmModal.onsetCount} detected transients
            </div>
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

          <div className="flex justify-end gap-2 pt-1">
            <button
              onClick={close}
              className="h-8 px-3.5 rounded bg-[#1E2129] hover:bg-[#272B35] text-[11.5px] text-[#C8CCD6]"
            >
              Cancel
            </button>
            <button
              onClick={apply}
              className="h-8 px-4 rounded bg-[#E59A3C] hover:bg-[#EEAC54] text-[#0C0C0E] text-[11.5px] font-bold"
            >
              Sync Project Tempo
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
