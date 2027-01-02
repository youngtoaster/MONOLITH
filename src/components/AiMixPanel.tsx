import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeftRight,
  Check,
  History,
  Layers,
  RotateCcw,
  Settings,
  Sliders,
  Trash2,
  Volume2,
  Wand2,
} from 'lucide-react';
import { useDawStore } from '../store/useDawStore';
import { AI_PROVIDER_SPECS } from '../utils/aiMixConfig';
import { formatDb, formatPan } from '../utils/dawMath';

interface PromptPreset {
  label: string;
  prompt: string;
}

const AI_MIX_PRESETS: PromptPreset[] = [
  {
    label: 'Radio pop vocal',
    prompt:
      'Mix a polished radio pop lead vocal: clean 95Hz high-pass, dip muddy 220Hz boxiness, transparent split-band de-esser, snappy FET + Opto compression, 3k presence, airy 10k shelf, and a tasteful plate reverb + subtle 1/8D stereo delay.',
  },
  {
    label: 'Warm R&B intimate',
    prompt:
      'Give this vocal a warm, intimate analog R&B pocket: Triode tube saturation, smooth Opto 3:1 compression, gentle de-essing, warm mid body, subtle stereo doubler spread, and lush dark plate reverb.',
  },
  {
    label: 'Crisp rap / trap',
    prompt:
      'Make this rap vocal punchy, upfront, and aggressive: tight low cut, crisp 4k bite, fast FET compression to lock every syllable forward, controlled sibilance, and short slap/1/8D delay throws without washing out.',
  },
  {
    label: 'Dry podcast / voiceover',
    prompt:
      'Clean broadcast voice: tight noise gate, high-pass at 85Hz, remove room boom, smooth de-esser, even voice-leveling compression, completely dry with zero reverb.',
  },
  {
    label: 'Lush ad-lib space',
    prompt:
      'Push this vocal track into wide background space: telephone/band-limited midrange focus, wide chorus + stereo doubler, lush long hall reverb and stereo ping-pong delay sitting slightly behind the lead.',
  },
  {
    label: 'Punchy drum bus',
    prompt:
      'Punchy glued drum mix: VCA bus compression with slow attack for transient snap, warm tape saturation, tight sub clean-up and crisp top crack.',
  },
  {
    label: 'Tight 808 & bass',
    prompt:
      'Lock in low-end bass weight: trim sub rumble below 32Hz, warm tube harmonic grit so bass translates on small speakers, solid compression and focused mono low end.',
  },
  {
    label: 'Streaming master',
    prompt:
      'Master polish for streaming release: clean linear EQ contour, gentle glue compression, subtle stereo width above bass, and transparent true-peak limiter.',
  },
];

export const AiMixPanel: React.FC = () => {
  const tracks = useDawStore((s) => s.tracks);
  const regions = useDawStore((s) => s.regions);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const selectTrack = useDawStore((s) => s.selectTrack);
  const aiMixConfig = useDawStore((s) => s.aiMixConfig);
  const aiMixBusy = useDawStore((s) => s.aiMixBusy);
  const aiMixError = useDawStore((s) => s.aiMixError);
  const aiMixByTrack = useDawStore((s) => s.aiMixByTrack);
  const runAiTrackMix = useDawStore((s) => s.runAiTrackMix);
  const setAiMixCompareView = useDawStore((s) => s.setAiMixCompareView);
  const revertTrackFromAiMix = useDawStore((s) => s.revertTrackFromAiMix);
  const finalizeAiMix = useDawStore((s) => s.finalizeAiMix);
  const auditionAiBackupTrack = useDawStore((s) => s.auditionAiBackupTrack);
  const openPluginWindow = useDawStore((s) => s.openPluginWindow);
  const setAudioSettingsModalOpen = useDawStore((s) => s.setAudioSettingsModalOpen);

  const mixableTracks = useMemo(
    () => tracks.filter((t) => t.kind !== 'vca'),
    [tracks],
  );

  const targetTrack = useMemo(() => {
    const selected = mixableTracks.find((t) => t.id === selectedTrackId);
    if (selected) return selected;
    return mixableTracks.find((t) => t.kind === 'audio') ?? mixableTracks[0] ?? null;
  }, [mixableTracks, selectedTrackId]);

  const [prompt, setPrompt] = useState('');
  const [removeBackupOnDecision, setRemoveBackupOnDecision] = useState(false);

  const aiState = targetTrack ? aiMixByTrack[targetTrack.id] : undefined;
  const activeRevision = aiState
    ? aiState.revisions[aiState.activeRevisionIndex] ?? aiState.revisions[aiState.revisions.length - 1]
    : undefined;
  const backupTrack = aiState?.backupTrackId
    ? tracks.find((t) => t.id === aiState.backupTrackId) ?? null
    : null;
  const listeningToBackup = Boolean(backupTrack && !backupTrack.mute && targetTrack?.mute);

  useEffect(() => {
    if (!prompt.trim() && targetTrack && aiState?.revisions.length) {
      const latest = aiState.revisions[aiState.revisions.length - 1];
      setPrompt(latest.prompt);
    }
  }, [targetTrack?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const trackRegions = useMemo(
    () => (targetTrack ? regions.filter((r) => r.trackId === targetTrack.id) : []),
    [regions, targetTrack],
  );

  const providerSpec = AI_PROVIDER_SPECS[aiMixConfig.provider];

  const handleSubmit = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!targetTrack || aiMixBusy || !prompt.trim()) return;
    void runAiTrackMix(targetTrack.id, prompt);
  };

  return (
    <div
      data-testid="ai-mix-panel"
      className="h-full bg-[#111317] text-[#E6E9F0] flex flex-col overflow-hidden"
    >
      {/* Top Status & Track Header */}
      <div className="px-4 py-2 border-b border-white/[0.06] bg-[#15181E] flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-7 h-7 rounded-[6px] bg-[#17252B] border border-[#38B2C4]/35 flex items-center justify-center shrink-0">
            <Wand2 className="w-3.5 h-3.5 text-[#5CC5D6]" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-[12px] font-semibold text-[#F0F2F7] tracking-tight">
                AI Mix Assistant
              </span>
              <span className="px-1.5 py-0.5 rounded-[4px] bg-white/[0.05] border border-white/[0.08] font-mono text-[10px] text-[#A2AAB8] truncate max-w-[230px]">
                {providerSpec.label} · {aiMixConfig.model || providerSpec.defaultModel}
              </span>
            </div>
            <p className="text-[11px] text-[#8B93A3] truncate">
              Describe the mix you want, then instant-switch Original vs AI or keep a muted backup track.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <label className="flex items-center gap-1.5 text-[11px] text-[#9BA3B4]">
            <span>Target</span>
            <select
              aria-label="Target Track for AI Mix"
              data-testid="ai-mix-track-select"
              value={targetTrack?.id ?? ''}
              onChange={(e) => selectTrack(e.target.value)}
              className="h-7 px-2 rounded-[5px] bg-[#0D0F13] border border-white/[0.1] text-[11.5px] font-medium text-[#ECEEF4] focus:border-[#38B2C4] outline-none"
            >
              {mixableTracks.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name} ({t.kind.toUpperCase()})
                  {aiMixByTrack[t.id] ? ' · AI Active' : ''}
                </option>
              ))}
            </select>
          </label>

          <button
            type="button"
            onClick={() => setAudioSettingsModalOpen(true)}
            title="Configure AI provider, model, or backup behavior in Studio Settings"
            className="h-7 px-2.5 rounded-[5px] bg-[#1C2028] hover:bg-[#242934] border border-white/[0.08] text-[11px] font-medium text-[#C8CDD8] flex items-center gap-1.5 transition-colors"
          >
            <Settings className="w-3.5 h-3.5 text-[#8B93A3]" />
            <span>AI Settings</span>
          </button>
        </div>
      </div>

      {/* Main Split Console */}
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[minmax(320px,1.05fr)_minmax(340px,1fr)] overflow-hidden">
        {/* Left: Prompt Composer & Presets */}
        <form
          onSubmit={handleSubmit}
          className="p-4 border-b lg:border-b-0 lg:border-r border-white/[0.06] flex flex-col gap-3 min-h-0 overflow-y-auto"
        >
          {targetTrack && (
            <div className="px-3 py-2 rounded-[6px] bg-[#0D0F13] border border-white/[0.06] flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className="w-2.5 h-2.5 rounded-full shrink-0"
                  style={{ backgroundColor: targetTrack.color }}
                />
                <span className="font-semibold text-[#ECEEF4] truncate">{targetTrack.name}</span>
                <span className="font-mono text-[#7E8696] tabular-nums">
                  {trackRegions.length} {trackRegions.length === 1 ? 'clip' : 'clips'}
                </span>
              </div>
              <div className="flex items-center gap-3 font-mono text-[10.5px] text-[#9BA3B4] tabular-nums">
                <span>Fader {formatDb(targetTrack.faderDb)}</span>
                <span>Pan {formatPan(targetTrack.pan)}</span>
                <span>{targetTrack.inserts.length} FX</span>
              </div>
            </div>
          )}

          <div className="flex flex-col gap-1.5 flex-1 min-h-[108px]">
            <div className="flex items-center justify-between">
              <label
                htmlFor="ai-mix-prompt-input"
                className="text-[11.5px] font-medium text-[#C8CDD8]"
              >
                Mix prompt
              </label>
              <span className="text-[10.5px] text-[#7E8696] font-mono">
                {aiState ? `Next run saves Rev ${aiState.revisions.length + 1}` : 'Captures Original snapshot'}
              </span>
            </div>
            <textarea
              id="ai-mix-prompt-input"
              data-testid="ai-mix-prompt-input"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  handleSubmit();
                }
              }}
              placeholder={
                targetTrack
                  ? `Tell the AI how to mix "${targetTrack.name}" (e.g., warmer low-mids, de-ess 6.5k, crisp vocal compression, subtle plate reverb)…`
                  : 'Select a track to mix…'
              }
              className="w-full flex-1 min-h-[84px] px-3 py-2.5 rounded-[6px] bg-[#0B0D10] border border-white/[0.1] focus:border-[#38B2C4] text-[12.5px] leading-relaxed text-[#F0F2F7] placeholder:text-[#5B6270] resize-none outline-none transition-colors"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-[11px] font-medium text-[#8B93A3]">Quick direction presets</span>
            <div className="flex flex-wrap gap-1.5">
              {AI_MIX_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => setPrompt(preset.prompt)}
                  className="h-6 px-2.5 rounded-[5px] bg-[#181B22] hover:bg-[#222732] border border-white/[0.08] text-[11px] text-[#C4C9D4] hover:text-white transition-colors"
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          {aiMixError && (
            <div
              data-testid="ai-mix-error-banner"
              className="px-3 py-2 rounded-[6px] bg-[#D64550]/12 border border-[#D64550]/35 text-[11.5px] text-[#F59BA2]"
            >
              {aiMixError}
            </div>
          )}

          <div className="flex items-center justify-between gap-3 pt-1">
            <span className="text-[11px] text-[#7E8696]">
              {aiMixConfig.keepOriginalBackupTrack
                ? 'Creates a muted "(Original)" backup track automatically.'
                : 'Backup track creation disabled in AI Settings.'}
            </span>
            <button
              type="submit"
              data-testid="ai-mix-run-btn"
              disabled={!targetTrack || aiMixBusy || !prompt.trim()}
              className="h-8 px-4 rounded-[6px] bg-[#38B2C4] hover:bg-[#49C4D6] disabled:opacity-45 text-[#091114] font-semibold text-[12px] flex items-center gap-1.5 shrink-0 transition-colors"
            >
              <Wand2 className="w-3.5 h-3.5" />
              <span>{aiMixBusy ? 'Mixing…' : aiState ? 'Refine AI Mix' : 'Mix Track with AI'}</span>
            </button>
          </div>
        </form>

        {/* Right: Before/After A/B Compare, Revision History, Applied Chain & Revert */}
        <div className="p-4 flex flex-col gap-3 min-h-0 overflow-y-auto bg-[#0E1014]">
          {!aiState || !targetTrack ? (
            <div className="h-full flex flex-col items-center justify-center text-center px-6 py-8 border border-dashed border-white/[0.08] rounded-[8px]">
              <ArrowLeftRight className="w-7 h-7 text-[#4E5564] mb-2.5" />
              <div className="text-[13px] font-semibold text-[#D6DBE5]">
                Ready for non-destructive AI mixing
              </div>
              <p className="text-[11.5px] text-[#838B9B] max-w-[38ch] mt-1 leading-relaxed">
                Before any EQ, compression, or vocal FX is applied, MONOLITH saves your exact starting track state and keeps an untouched backup track so you can A/B compare or revert anytime.
              </p>
            </div>
          ) : (
            <>
              {/* Live A/B Switcher */}
              <div className="p-3 rounded-[7px] bg-[#15181E] border border-white/[0.08] flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="ai-mix-compare-original-btn"
                    onClick={() => setAiMixCompareView(targetTrack.id, 'original')}
                    className={`h-7 px-3 rounded-[5px] text-[11.5px] font-semibold border transition-colors ${
                      aiState.activeView === 'original'
                        ? 'bg-[#E59A3C]/20 border-[#E59A3C]/60 text-[#F4BD6D]'
                        : 'bg-[#0E1014] border-white/[0.08] text-[#9BA3B4] hover:text-white'
                    }`}
                  >
                    A · Original
                  </button>
                  <button
                    type="button"
                    data-testid="ai-mix-compare-ai-btn"
                    onClick={() => setAiMixCompareView(targetTrack.id, 'ai')}
                    className={`h-7 px-3 rounded-[5px] text-[11.5px] font-semibold border transition-colors ${
                      aiState.activeView === 'ai'
                        ? 'bg-[#38B2C4]/20 border-[#38B2C4]/60 text-[#72DCEB]'
                        : 'bg-[#0E1014] border-white/[0.08] text-[#9BA3B4] hover:text-white'
                    }`}
                  >
                    B · AI Mix (Rev {aiState.activeRevisionIndex + 1})
                  </button>
                </div>

                {backupTrack && (
                  <button
                    type="button"
                    data-testid="ai-mix-audition-backup-btn"
                    onClick={() => auditionAiBackupTrack(targetTrack.id, !listeningToBackup)}
                    title={`Toggle between "${targetTrack.name}" and "${backupTrack.name}"`}
                    className={`h-7 px-2.5 rounded-[5px] border text-[11px] font-medium flex items-center gap-1.5 transition-colors ${
                      listeningToBackup
                        ? 'bg-[#E59A3C]/18 border-[#E59A3C]/50 text-[#F4BD6D]'
                        : 'bg-[#0E1014] border-white/[0.08] text-[#B4BBC8] hover:text-white'
                    }`}
                  >
                    <Volume2 className="w-3.5 h-3.5" />
                    <span>{listeningToBackup ? 'Hearing (Original) Track' : 'Audition Backup Track'}</span>
                  </button>
                )}
              </div>

              {/* Revision Strip */}
              {aiState.revisions.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center gap-1 text-[11px] text-[#8B93A3] mr-1">
                    <History className="w-3 h-3" />
                    Revisions:
                  </span>
                  {aiState.revisions.map((rev, idx) => {
                    const active = aiState.activeView === 'ai' && aiState.activeRevisionIndex === idx;
                    return (
                      <button
                        key={rev.id}
                        type="button"
                        onClick={() => setAiMixCompareView(targetTrack.id, 'ai', idx)}
                        title={rev.prompt}
                        className={`h-6 px-2 rounded-[4px] font-mono text-[10.5px] border transition-colors ${
                          active
                            ? 'bg-[#38B2C4]/18 border-[#38B2C4]/50 text-[#72DCEB]'
                            : 'bg-[#161920] border-white/[0.06] text-[#9BA3B4] hover:text-white'
                        }`}
                      >
                        Rev {idx + 1}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Summary & Applied DSP Chain */}
              {activeRevision && (
                <div className="p-3 rounded-[7px] bg-[#14171D] border border-white/[0.07] flex flex-col gap-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="text-[12px] font-medium text-[#ECEEF4] leading-snug">
                      {aiState.activeView === 'original'
                        ? `Previewing untouched pre-AI state for "${targetTrack.name}"`
                        : activeRevision.summary}
                    </div>
                    <span className="font-mono text-[10px] text-[#7E8696] shrink-0">
                      {activeRevision.providerLabel}
                    </span>
                  </div>

                  {activeRevision.changes.length > 0 && (
                    <ul className="space-y-1 text-[11px] text-[#A9B1C0] list-disc pl-4">
                      {activeRevision.changes.map((c, idx) => (
                        <li key={idx}>{c}</li>
                      ))}
                    </ul>
                  )}

                  {/* Clickable Live Insert Rack */}
                  <div className="pt-2 border-t border-white/[0.06]">
                    <div className="flex items-center justify-between mb-1.5">
                      <span className="inline-flex items-center gap-1 text-[10.5px] font-medium text-[#8B93A3]">
                        <Layers className="w-3 h-3" />
                        Active chain ({targetTrack.inserts.length} inserts · {formatDb(targetTrack.faderDb)})
                      </span>
                      <span className="text-[10px] text-[#6B7384]">Click an insert to open editor</span>
                    </div>
                    {targetTrack.inserts.length === 0 ? (
                      <div className="text-[11px] text-[#687082] py-1.5">
                        No insert plug-ins on active view.
                      </div>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {targetTrack.inserts.map((plg) => (
                          <button
                            key={plg.id}
                            type="button"
                            onClick={() => openPluginWindow(targetTrack.id, plg.id)}
                            className={`h-6 px-2 rounded-[4px] border text-[11px] flex items-center gap-1.5 transition-colors ${
                              plg.bypass
                                ? 'bg-[#101216] border-white/[0.06] text-[#687082] line-through'
                                : 'bg-[#191E26] hover:bg-[#232A35] border-[#38B2C4]/30 text-[#DCE2EE]'
                            }`}
                          >
                            <Sliders className="w-3 h-3 text-[#5CC5D6]" />
                            <span>{plg.name}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Decision Bar: Revert vs Keep */}
              <div className="mt-auto pt-2 border-t border-white/[0.06] flex flex-wrap items-center justify-between gap-2">
                {backupTrack ? (
                  <label className="flex items-center gap-1.5 text-[11px] text-[#8E96A6] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={removeBackupOnDecision}
                      onChange={(e) => setRemoveBackupOnDecision(e.target.checked)}
                      className="accent-[#38B2C4]"
                    />
                    <span>Also delete "{backupTrack.name}"</span>
                  </label>
                ) : (
                  <span className="text-[11px] text-[#788090]">
                    Original snapshot stored in session undo history.
                  </span>
                )}

                <div className="flex items-center gap-2 ml-auto">
                  <button
                    type="button"
                    data-testid="ai-mix-revert-btn"
                    onClick={() => revertTrackFromAiMix(targetTrack.id, removeBackupOnDecision)}
                    className="h-7 px-3 rounded-[5px] bg-[#25171A] hover:bg-[#341F24] border border-[#D64550]/40 text-[#F4959D] text-[11.5px] font-medium flex items-center gap-1.5 transition-colors"
                  >
                    {removeBackupOnDecision ? <Trash2 className="w-3.5 h-3.5" /> : <RotateCcw className="w-3.5 h-3.5" />}
                    <span>Revert to Original</span>
                  </button>

                  <button
                    type="button"
                    data-testid="ai-mix-keep-btn"
                    onClick={() => {
                      if (aiState.activeView === 'original') {
                        setAiMixCompareView(targetTrack.id, 'ai');
                      }
                      finalizeAiMix(targetTrack.id, removeBackupOnDecision);
                    }}
                    className="h-7 px-3 rounded-[5px] bg-[#182B22] hover:bg-[#20392D] border border-[#45C486]/45 text-[#85EBB8] text-[11.5px] font-semibold flex items-center gap-1.5 transition-colors"
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>Keep AI Mix</span>
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
