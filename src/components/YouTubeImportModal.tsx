import React, { useState } from 'react';
import { Activity, CheckCircle2, ExternalLink, Tag, X, Youtube } from 'lucide-react';
import { engineBridge } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import type { SourceBeatMetadata } from '../types/daw';
import { validateYouTubeUrl } from '../utils/dawMath';

export const YouTubeImportModal: React.FC = () => {
  const open = useDawStore((s) => s.youtubeModalOpen);
  const setOpen = useDawStore((s) => s.setYoutubeModalOpen);
  const addImportedYouTubeBeat = useDawStore((s) => s.addImportedYouTubeBeat);

  const [url, setUrl] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [stage, setStage] = useState<'idle' | 'fetching' | 'converting' | 'analyzing' | 'ready'>('idle');
  const [result, setResult] = useState<SourceBeatMetadata | null>(null);
  const [bpmMultiplier, setBpmMultiplier] = useState<0.5 | 1 | 2>(1);
  const [syncTempo, setSyncTempo] = useState(true);

  if (!open) return null;

  const resetAndClose = () => {
    setError(null);
    setStage('idle');
    setResult(null);
    setBpmMultiplier(1);
    setOpen(false);
  };

  const handleAnalyze = async (e: React.FormEvent) => {
    e.preventDefault();
    const check = validateYouTubeUrl(url);
    if (!check.valid) {
      setError(check.error ?? 'Invalid YouTube URL.');
      return;
    }
    setError(null);
    setResult(null);
    setStage('fetching');

    try {
      await new Promise((r) => setTimeout(r, 120));
      setStage('converting');
      await new Promise((r) => setTimeout(r, 120));
      setStage('analyzing');
      const meta = await engineBridge.importYouTubeBeat(url);
      setResult(meta);
      setBpmMultiplier(1);
      setStage('ready');
    } catch (err) {
      setStage('idle');
      setError(err instanceof Error ? err.message : 'Failed to import YouTube beat.');
    }
  };

  const chosenBpm = result
    ? bpmMultiplier === 0.5
      ? result.halfTimeBpm
      : bpmMultiplier === 2
        ? result.doubleTimeBpm
        : result.detectedBpm
    : 0;

  const handleCommit = () => {
    if (!result) return;
    const adjusted: SourceBeatMetadata = {
      ...result,
      detectedBpm: chosenBpm,
      wavTags: {
        ...result.wavTags,
        tbpm: String(Math.round(chosenBpm)),
      },
    };
    addImportedYouTubeBeat(adjusted, syncTempo);
    setUrl('');
    setResult(null);
    setStage('idle');
    setError(null);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="yt-import-title"
      className="fixed inset-0 bg-black/65 backdrop-blur-sm flex items-center justify-center p-4 z-50"
    >
      <div className="w-[540px] max-w-full bg-[#141519] border border-white/[0.1] rounded-[8px] shadow-[0_24px_64px_rgba(0,0,0,0.78)] overflow-hidden">
        <div className="h-[44px] px-4 bg-[#191B20] border-b border-white/[0.07] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Youtube className="w-4 h-4 text-[#E59A3C]" />
            <h2 id="yt-import-title" className="text-[13px] font-semibold text-[#F1F2F4]">
              Import Beat from YouTube
            </h2>
          </div>
          <button
            type="button"
            aria-label="Close YouTube import dialog"
            onClick={resetAndClose}
            className="w-7 h-7 flex items-center justify-center text-[#8E93A0] hover:text-white rounded-[5px] hover:bg-white/[0.06] transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 flex flex-col gap-4">
          <form onSubmit={handleAnalyze} noValidate className="flex flex-col gap-2">
            <label htmlFor="yt-url-input" className="text-[11px] font-medium text-[#C8CCD6]">
              YouTube Video URL
            </label>
            <div className="flex gap-2">
              <input
                id="yt-url-input"
                type="url"
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value);
                  if (error) setError(null);
                }}
                placeholder="https://www.youtube.com/watch?v=..."
                className="hw-well flex-1 h-9 border border-white/[0.08] focus:border-[#E59A3C]/65 rounded-[5px] px-3 text-[12px] font-mono text-[#F1F2F4] placeholder:text-[#555A66]"
              />
              <button
                type="submit"
                disabled={stage === 'fetching' || stage === 'converting' || stage === 'analyzing'}
                className="h-9 px-4 bg-[#E59A3C] hover:bg-[#EEAA52] disabled:opacity-50 text-[#0C0C0E] text-[11.5px] font-semibold rounded-[5px] shadow-[inset_0_1px_0_rgba(255,255,255,0.25)] transition-all whitespace-nowrap shrink-0"
              >
                {stage === 'fetching'
                  ? 'Fetching...'
                  : stage === 'converting'
                    ? 'Converting...'
                    : stage === 'analyzing'
                      ? 'Finding BPM...'
                      : 'Fetch & Analyze'}
              </button>
            </div>
            {error && (
              <p role="alert" className="text-[11px] text-[#F06C76]">
                {error}
              </p>
            )}
            <p className="text-[10.5px] text-[#7A7F8C] leading-relaxed">
              Pipeline: <span className="font-mono text-[#A4A8B3]">yt-dlp --dump-json</span> → lossless <span className="font-mono text-[#A4A8B3]">ffmpeg</span> 24-bit/48kHz stereo WAV into <span className="font-mono text-[#A4A8B3]">/audio/</span> → native <span className="font-mono text-[#A4A8B3]">rustfft</span> BPM detection → <span className="font-mono text-[#A4A8B3]">lofty</span> WAV tag embedding.
            </p>
          </form>

          {result && (
            <div className="bg-[#0F1014] border border-white/[0.08] rounded-[6px] p-3.5 flex flex-col gap-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-[10px] text-[#52D19A] mb-0.5">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Converted to 24-bit / 48 kHz Stereo WAV</span>
                  </div>
                  <div className="text-[12.5px] font-semibold text-[#F1F2F4] leading-snug">
                    {result.videoTitle}
                  </div>
                  <div className="text-[11px] text-[#8E93A0] mt-0.5 flex items-center gap-2">
                    <span>{result.channelName}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">
                      {Math.floor(result.durationSeconds / 60)}:
                      {String(Math.floor(result.durationSeconds % 60)).padStart(2, '0')}
                    </span>
                    <span aria-hidden="true">·</span>
                    <a
                      href={result.youtubeUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-0.5 text-[#5CC5D6] hover:underline"
                    >
                      Source <ExternalLink className="w-2.5 h-2.5" />
                    </a>
                  </div>
                </div>
              </div>

              <div className="hardware-lcd border border-white/[0.07] rounded-[5px] p-3 flex items-center justify-between gap-3">
                <div>
                  <span className="text-[9.5px] text-[#7A7F8C] block">Detected Tempo (rustfft)</span>
                  <div className="flex items-baseline gap-1.5 mt-0.5">
                    <span className="font-mono tabular-nums text-[24px] font-semibold text-[#F0AD54] leading-none">
                      {chosenBpm.toFixed(1)}
                    </span>
                    <span className="font-mono text-[10px] text-[#7A7F8C]">BPM</span>
                    <span className="font-mono text-[9.5px] text-[#5CC5D6] ml-1">
                      {Math.round(result.confidence * 100)}% conf
                    </span>
                  </div>
                </div>
                <div className="hw-well flex items-center p-[2px] gap-[2px] rounded-[5px]">
                  {(
                    [
                      [0.5, `÷2 (${result.halfTimeBpm})`],
                      [1, `1× (${result.detectedBpm})`],
                      [2, `×2 (${result.doubleTimeBpm})`],
                    ] as const
                  ).map(([mult, label]) => (
                    <button
                      key={mult}
                      type="button"
                      aria-pressed={bpmMultiplier === mult}
                      onClick={() => setBpmMultiplier(mult)}
                      className={`px-2 py-1 font-mono text-[10px] rounded-[3px] transition-all ${
                        bpmMultiplier === mult
                          ? 'bg-[#E59A3C]/24 text-[#F5C075] font-semibold'
                          : 'text-[#8E93A0] hover:text-white'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="bg-[#141519] border border-white/[0.06] rounded-[5px] p-2.5 text-[10px]">
                <div className="flex items-center gap-1.5 text-[#D8DCE3] font-medium mb-1">
                  <Tag className="w-3 h-3 text-[#38B2C4]" />
                  <span>Embedded WAV Tags (lofty · RIFF INFO / ID3v2)</span>
                </div>
                <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 font-mono text-[9.5px] text-[#8E93A0]">
                  <span className="truncate">Title = {result.wavTags.title}</span>
                  <span className="truncate">Artist = {result.wavTags.artist}</span>
                  <span className="truncate">Comment = {result.wavTags.comment}</span>
                  <span className="text-[#F2B15B]">TBPM = {Math.round(chosenBpm)}</span>
                </div>
                <div className="font-mono text-[9px] text-[#666B77] mt-1 truncate">
                  Bundle path: {result.wavRelativePath} · Saved to project.json → sourceBeats[]
                </div>
              </div>

              <label className="flex items-center gap-2 text-[11px] text-[#C8CCD6] cursor-pointer">
                <input
                  type="checkbox"
                  checked={syncTempo}
                  onChange={(e) => setSyncTempo(e.target.checked)}
                  className="accent-[#E59A3C]"
                />
                <span>Sync Project Tempo to Beat ({chosenBpm.toFixed(1)} BPM)</span>
              </label>

              <div className="flex justify-end gap-2 pt-2 border-t border-white/[0.07]">
                <button
                  type="button"
                  onClick={resetAndClose}
                  className="hw-keycap h-8 px-3.5 text-[11px] text-[#C8CCD6] hover:text-white border border-white/[0.07] rounded-[5px] transition-all"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleCommit}
                  className="h-8 px-4 text-[11px] font-semibold bg-[#E59A3C] hover:bg-[#EEAA52] text-[#0C0C0E] rounded-[5px] shadow-[inset_0_1px_0_rgba(255,255,255,0.25)] transition-all"
                >
                  Add Beat to Timeline
                </button>
              </div>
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

  const displayBpm =
    bpmModal.selectedMultiplier === 0.5
      ? bpmModal.halfTimeBpm
      : bpmModal.selectedMultiplier === 2
        ? bpmModal.doubleTimeBpm
        : bpmModal.detectedBpm;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="find-bpm-title"
      className="fixed inset-0 bg-black/65 backdrop-blur-sm flex items-center justify-center p-4 z-50"
    >
      <div className="w-[420px] max-w-full bg-[#141519] border border-white/[0.1] rounded-[8px] shadow-[0_24px_64px_rgba(0,0,0,0.78)] overflow-hidden">
        <div className="h-[42px] px-4 bg-[#191B20] border-b border-white/[0.07] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Activity className="w-4 h-4 text-[#E59A3C]" />
            <h2 id="find-bpm-title" className="text-[12.5px] font-semibold text-[#F1F2F4]">
              Find BPM — Onset & Autocorrelation
            </h2>
          </div>
          <button
            type="button"
            aria-label="Close Find BPM dialog"
            onClick={close}
            className="w-6 h-6 flex items-center justify-center text-[#8E93A0] hover:text-white rounded-[4px] hover:bg-white/[0.06] transition-colors"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="p-4 flex flex-col gap-3.5">
          <div className="text-[11px] text-[#8E93A0] truncate">
            Region: <span className="text-[#ECEEF2] font-medium">{bpmModal.regionName}</span>
          </div>

          <div className="hardware-lcd border border-white/[0.07] rounded-[6px] p-3.5 flex flex-col items-center">
            <div className="flex items-baseline gap-1.5">
              <span className="font-mono tabular-nums text-[34px] font-bold text-[#F0AD54] leading-none">
                {displayBpm.toFixed(1)}
              </span>
              <span className="font-mono text-[11px] text-[#7A7F8C]">BPM</span>
            </div>
            <div className="text-[10px] font-mono text-[#5CC5D6] mt-1">
              Confidence {Math.round(bpmModal.confidence * 100)}% · {bpmModal.onsetCount} detected transients
            </div>
          </div>

          <div className="hw-well grid grid-cols-3 p-[3px] gap-[3px] rounded-[6px]">
            {(
              [
                [0.5, `÷2 Half`, bpmModal.halfTimeBpm],
                [1, `1× Base`, bpmModal.detectedBpm],
                [2, `×2 Double`, bpmModal.doubleTimeBpm],
              ] as const
            ).map(([mult, label, val]) => (
              <button
                key={mult}
                type="button"
                aria-pressed={bpmModal.selectedMultiplier === mult}
                onClick={() => setMultiplier(mult)}
                className={`py-1.5 rounded-[4px] flex flex-col items-center transition-all ${
                  bpmModal.selectedMultiplier === mult
                    ? 'bg-[#E59A3C]/22 text-[#F5C075] shadow-[inset_0_0_0_1px_rgba(229,154,60,0.45)]'
                    : 'text-[#8E93A0] hover:text-white hover:bg-white/[0.05]'
                }`}
              >
                <span className="text-[10px] font-semibold">{label}</span>
                <span className="font-mono tabular-nums text-[9.5px]">{val.toFixed(1)}</span>
              </button>
            ))}
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-white/[0.07]">
            <button
              type="button"
              onClick={close}
              className="hw-keycap h-8 px-3.5 text-[11px] border border-white/[0.07] rounded-[5px] text-[#C8CCD6] hover:text-white transition-all"
            >
              Close
            </button>
            <button
              type="button"
              onClick={apply}
              className="h-8 px-4 text-[11px] font-semibold bg-[#E59A3C] hover:bg-[#EEAA52] text-[#0C0C0E] rounded-[5px] shadow-[inset_0_1px_0_rgba(255,255,255,0.25)] transition-all"
            >
              Sync Project Tempo to Beat
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
