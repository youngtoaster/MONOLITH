import React, { useEffect, useRef, useState } from 'react';
import { Activity, Layers, Scissors, SlidersHorizontal } from 'lucide-react';
import { engineBridge } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import { clamp, computeStripSilenceSegments, formatDb } from '../utils/dawMath';

export const WaveformEditor: React.FC = () => {
  const regions = useDawStore((s) => s.regions);
  const selectedRegionId = useDawStore((s) => s.selectedRegionId);
  const selectRegion = useDawStore((s) => s.selectRegion);
  const updateRegion = useDawStore((s) => s.updateRegion);
  const applyStripSilence = useDawStore((s) => s.applyStripSilence);
  const swipeCompRange = useDawStore((s) => s.swipeCompRange);
  const setCompSegmentTake = useDawStore((s) => s.setCompSegmentTake);
  const openFindBpmForRegion = useDawStore((s) => s.openFindBpmForRegion);

  const audioRegions = regions.filter((r) => r.kind === 'audio');
  const region =
    audioRegions.find((r) => r.id === selectedRegionId) ??
    audioRegions.find((r) => r.takeFolder) ??
    audioRegions[0] ??
    null;

  const [showTransients, setShowTransients] = useState(true);
  const [stripThresh, setStripThresh] = useState(region?.stripSilenceThresholdDb ?? -32);
  const [previewSilence, setPreviewSilence] = useState(false);
  const swipeRef = useRef<{ takeId: string; startBeat: number } | null>(null);
  const mainCanvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (region?.stripSilenceThresholdDb !== undefined) {
      setStripThresh(region.stripSilenceThresholdDb);
    }
  }, [region?.id, region?.stripSilenceThresholdDb]);

  useEffect(() => {
    const canvas = mainCanvasRef.current;
    if (!canvas || !region || !region.peaks) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.clientWidth || 900;
    const h = canvas.clientHeight || 110;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#08090B';
    ctx.fillRect(0, 0, w, h);

    // Beat grid lines
    const beats = Math.max(1, region.durationBeats);
    for (let b = 0; b <= Math.ceil(beats); b++) {
      const x = (b / beats) * w;
      ctx.strokeStyle = b % 4 === 0 ? 'rgba(255,255,255,0.08)' : 'rgba(255,255,255,0.03)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }

    // Center zero-axis
    const midY = h / 2;
    ctx.strokeStyle = 'rgba(255,255,255,0.1)';
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(w, midY);
    ctx.stroke();

    // Strip silence threshold preview bands
    if (previewSilence) {
      const threshLin = Math.pow(10, stripThresh / 20);
      const ty = threshLin * (h * 0.44);
      ctx.fillStyle = 'rgba(229, 154, 60, 0.09)';
      ctx.fillRect(0, midY - ty, w, ty * 2);
      ctx.strokeStyle = 'rgba(229, 154, 60, 0.6)';
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(0, midY - ty);
      ctx.lineTo(w, midY - ty);
      ctx.moveTo(0, midY + ty);
      ctx.lineTo(w, midY + ty);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Main composite waveform peaks
    const peaks = region.peaks;
    const gainLin = clamp(Math.pow(10, region.clipGainDb / 20), 0.15, 2.5);
    const step = w / peaks.length;

    for (let i = 0; i < peaks.length; i++) {
      const beatPos = (i / peaks.length) * beats;
      let fade = 1;
      if (region.fadeInBeats > 0 && beatPos < region.fadeInBeats) {
        fade *= beatPos / region.fadeInBeats;
      }
      if (region.fadeOutBeats > 0 && beatPos > beats - region.fadeOutBeats) {
        fade *= (beats - beatPos) / region.fadeOutBeats;
      }
      const amp = clamp(peaks[i] * gainLin * fade, 0.01, 1) * (h * 0.44);
      const segColor = region.takeFolder
        ? (() => {
            const seg = region.takeFolder!.segments.find(
              (s) => beatPos >= s.startBeat && beatPos <= s.endBeat,
            );
            return region.takeFolder!.takes.find((t) => t.id === seg?.takeId)?.color ?? region.color;
          })()
        : region.color;

      ctx.fillStyle = segColor;
      ctx.fillRect(i * step, midY - amp, Math.max(1.2, step - 0.5), Math.max(1.5, amp * 2));
    }

    // Transient detection markers
    if (showTransients && region.transients) {
      ctx.strokeStyle = 'rgba(241, 242, 244, 0.25)';
      ctx.lineWidth = 1;
      for (const tb of region.transients) {
        const tx = (tb / beats) * w;
        ctx.beginPath();
        ctx.moveTo(tx, 0);
        ctx.lineTo(tx, 10);
        ctx.stroke();
        ctx.fillStyle = '#38B2C4';
        ctx.fillRect(tx - 1.5, 0, 3, 4);
      }
    }

    // Fade curves
    if (region.fadeInBeats > 0) {
      const fw = Math.min(w * 0.4, (region.fadeInBeats / beats) * w);
      ctx.strokeStyle = '#E59A3C';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(0, h);
      ctx.quadraticCurveTo(fw * 0.35, h * 0.15, fw, 0);
      ctx.stroke();
    }
    if (region.fadeOutBeats > 0) {
      const fw = Math.min(w * 0.4, (region.fadeOutBeats / beats) * w);
      ctx.strokeStyle = '#E59A3C';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(w - fw, 0);
      ctx.quadraticCurveTo(w - fw * 0.35, h * 0.15, w, h);
      ctx.stroke();
    }
  }, [region, showTransients, previewSilence, stripThresh]);

  if (!region) {
    return (
      <div className="h-full flex items-center justify-center text-[12px] text-[#7A7F8C]">
        Select an audio region on the timeline to inspect its waveform or vocal Take Folder.
      </div>
    );
  }

  const detectedPhraseCount = region.peaks
    ? computeStripSilenceSegments(region.peaks, region.durationBeats, stripThresh, 0.5).length
    : 0;

  return (
    <div className="h-full flex flex-col bg-[#0C0C0E] overflow-hidden" data-testid="waveform-editor">
      {/* Waveform & Vocal Cleanup Toolbar */}
      <div className="h-[34px] bg-[#111216] border-b border-white/[0.06] px-3 flex items-center justify-between gap-2 shrink-0 overflow-x-auto">
        <div className="flex items-center gap-2 shrink-0">
          <select
            aria-label="Select audio region to edit"
            value={region.id}
            onChange={(e) => selectRegion(e.target.value)}
            className="hw-well h-6 border border-white/[0.07] rounded-[4px] text-[10.5px] text-[#ECEEF2] px-2 max-w-[215px]"
          >
            {audioRegions.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            aria-pressed={showTransients}
            onClick={() => setShowTransients((v) => !v)}
            className={`h-6 px-2.5 text-[10px] font-medium rounded-[4px] transition-colors whitespace-nowrap ${
              showTransients
                ? 'bg-[#38B2C4]/18 text-[#69CDDC] shadow-[inset_0_0_0_1px_rgba(56,178,196,0.35)]'
                : 'hw-well text-[#8E93A0] hover:text-white'
            }`}
          >
            Transients ({region.transients?.length ?? 0})
          </button>

          <button
            type="button"
            onClick={() => void openFindBpmForRegion(region.id)}
            className="h-6 px-2.5 flex items-center gap-1 text-[10px] font-medium bg-[#E59A3C]/16 hover:bg-[#E59A3C]/24 rounded-[4px] text-[#F2B15B] shadow-[inset_0_0_0_1px_rgba(229,154,60,0.35)] transition-colors whitespace-nowrap"
          >
            <Activity className="w-3 h-3" />
            <span>Find BPM &amp; Key</span>
          </button>
        </div>

        {/* Clip Gain, Slip Edit, Fades & Strip Silence */}
        <div className="flex items-center gap-3 text-[9.5px] text-[#8E93A0] shrink-0">
          <label className="flex items-center gap-1.5 whitespace-nowrap">
            <span>Clip Gain</span>
            <input
              type="range"
              aria-label="Waveform clip gain"
              min={-18}
              max={12}
              step={0.5}
              value={region.clipGainDb}
              onChange={(e) => updateRegion(region.id, { clipGainDb: parseFloat(e.target.value) })}
              className="mono-slider w-14"
            />
            <span className="font-mono tabular-nums text-[#ECEEF2] w-8">
              {formatDb(region.clipGainDb)}
            </span>
          </label>

          <label className="flex items-center gap-1.5 whitespace-nowrap">
            <span>Fade In</span>
            <input
              type="range"
              aria-label="Fade in beats"
              min={0}
              max={4}
              step={0.05}
              value={region.fadeInBeats}
              onChange={(e) => updateRegion(region.id, { fadeInBeats: parseFloat(e.target.value) })}
              className="mono-slider w-12"
            />
          </label>

          <label className="flex items-center gap-1.5 whitespace-nowrap">
            <span>Fade Out</span>
            <input
              type="range"
              aria-label="Fade out beats"
              min={0}
              max={4}
              step={0.05}
              value={region.fadeOutBeats}
              onChange={(e) => updateRegion(region.id, { fadeOutBeats: parseFloat(e.target.value) })}
              className="mono-slider w-12"
            />
          </label>

          <div className="flex items-center gap-2 pl-2.5 border-l border-white/[0.07]">
            <label className="flex items-center gap-1.5 whitespace-nowrap">
              <Scissors className="w-3 h-3 text-[#E59A3C]" />
              <span>Gate</span>
              <input
                type="range"
                aria-label="Strip silence threshold dB"
                min={-54}
                max={-8}
                step={1}
                value={stripThresh}
                onFocus={() => setPreviewSilence(true)}
                onMouseEnter={() => setPreviewSilence(true)}
                onMouseLeave={() => setPreviewSilence(false)}
                onChange={(e) => {
                  setPreviewSilence(true);
                  setStripThresh(parseInt(e.target.value, 10));
                }}
                className="mono-slider w-14"
              />
              <span className="font-mono tabular-nums text-[#F2B15B] w-9">{stripThresh}dB</span>
            </label>
            <button
              type="button"
              onClick={() => applyStripSilence(region.id, stripThresh)}
              className="hw-keycap h-6 px-2.5 flex items-center gap-1 text-[10px] font-medium border border-white/[0.07] rounded-[4px] text-[#F1F2F4] active:scale-[0.97] transition-colors whitespace-nowrap"
            >
              <SlidersHorizontal className="w-2.5 h-2.5 text-[#E59A3C]" />
              <span>Strip Silence ({detectedPhraseCount})</span>
            </button>
          </div>
        </div>
      </div>

      {/* Main Composite Waveform + Optional Take Folder (Swipe-to-Comp) */}
      <div className="flex-1 min-h-0 flex flex-col overflow-y-auto p-2.5 gap-2">
        {/* Composite Master Lane */}
        <div className="border border-white/[0.07] rounded-[6px] overflow-hidden bg-[#08090B] shrink-0">
          <div className="h-[22px] px-2.5 bg-[#141519] border-b border-white/[0.06] flex items-center justify-between text-[9.5px]">
            <span className="font-medium text-[#ECEEF2]">
              {region.takeFolder ? `Active Composite — ${region.takeFolder.activeCompName}` : region.name}
            </span>
            <span className="font-mono tabular-nums text-[#7A7F8C]">
              Slip Offset {region.offsetBeats.toFixed(2)} b · {region.wavPath ?? '48kHz / 24-bit WAV'}
            </span>
          </div>
          <div className={region.takeFolder ? 'h-[64px]' : 'h-[210px]'}>
            <canvas
              ref={mainCanvasRef}
              title="Click to seek playhead inside region"
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const ratio = clamp((e.clientX - rect.left) / rect.width, 0, 1);
                engineBridge.setPlayheadBeats(region.startBeat + ratio * region.durationBeats);
              }}
              className="w-full h-full block cursor-pointer"
            />
          </div>
        </div>

        {/* Take Folders (Swipe-to-Comp) */}
        {region.takeFolder && (
          <div
            className="border border-white/[0.07] rounded-[6px] overflow-hidden bg-[#111216] flex flex-col"
            data-testid="take-folder-comp"
          >
            <div className="h-[24px] px-3 bg-[#15171C] border-b border-white/[0.06] flex items-center justify-between text-[10px]">
              <div className="flex items-center gap-1.5 text-[#F2B15B] font-medium">
                <Layers className="w-3 h-3" />
                <span>Take Folder — Quick Swipe Comping ({region.takeFolder.takes.length} Takes)</span>
              </div>
              <span className="text-[9.5px] text-[#7A7F8C]">
                Click or drag across any take lane to assign that phrase to the composite
              </span>
            </div>

            {/* Segment quick selector strip */}
            <div className="grid grid-cols-4 border-b border-white/[0.06] bg-[#0D0E11] text-[9px] font-mono">
              {region.takeFolder.segments.slice(0, 4).map((seg, i) => {
                const tk = region.takeFolder!.takes.find((t) => t.id === seg.takeId);
                return (
                  <div
                    key={seg.id}
                    className="px-2.5 py-1 border-r last:border-r-0 border-white/[0.06] flex items-center justify-between"
                  >
                    <span className="text-[#787D8A]">
                      Bar {Math.floor(seg.startBeat / 4) + 1}–{Math.ceil(seg.endBeat / 4)}
                    </span>
                    <button
                      type="button"
                      aria-label={`Cycle take for phrase ${i + 1}`}
                      onClick={() => {
                        const takes = region.takeFolder!.takes;
                        const curIdx = takes.findIndex((t) => t.id === seg.takeId);
                        const nextTake = takes[(curIdx + 1) % takes.length];
                        setCompSegmentTake(region.id, seg.id, nextTake.id);
                      }}
                      className="text-[#ECEEF2] hover:text-[#F2B15B] truncate ml-1 transition-colors"
                    >
                      {tk?.name.split('—')[0].trim()}
                    </button>
                  </div>
                );
              })}
            </div>

            {/* Individual Swipeable Take Lanes */}
            <div className="divide-y divide-white/[0.05]">
              {region.takeFolder.takes.map((take) => {
                const activeSegs = region.takeFolder!.segments.filter((s) => s.takeId === take.id);
                return (
                  <div key={take.id} className="flex h-[28px] items-stretch">
                    <div className="w-[164px] shrink-0 px-2.5 bg-[#141519] border-r border-white/[0.06] flex items-center justify-between gap-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className="w-1.5 h-3.5 rounded-full shrink-0"
                          style={{ backgroundColor: take.color }}
                        />
                        <span className="text-[9.5px] text-[#E5E7EE] truncate">{take.name}</span>
                      </div>
                      <span className="font-mono text-[8.5px] text-[#696E7B] shrink-0">
                        {take.recordedAt}
                      </span>
                    </div>
                    <div
                      role="button"
                      tabIndex={0}
                      aria-label={`Swipe comp on ${take.name}`}
                      onPointerDown={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        const beat = Math.floor(((e.clientX - rect.left) / rect.width) * region.durationBeats);
                        swipeRef.current = { takeId: take.id, startBeat: beat };
                        e.currentTarget.setPointerCapture(e.pointerId);
                      }}
                      onPointerUp={(e) => {
                        if (!swipeRef.current) return;
                        const rect = e.currentTarget.getBoundingClientRect();
                        const endBeat = Math.ceil(((e.clientX - rect.left) / rect.width) * region.durationBeats);
                        const lo = Math.min(swipeRef.current.startBeat, endBeat);
                        const hi = Math.max(lo + 4, Math.max(swipeRef.current.startBeat, endBeat));
                        swipeCompRange(region.id, take.id, lo, Math.min(region.durationBeats, hi));
                        swipeRef.current = null;
                      }}
                      onClick={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        const beat = ((e.clientX - rect.left) / rect.width) * region.durationBeats;
                        const blockStart = Math.floor(beat / 4) * 4;
                        swipeCompRange(region.id, take.id, blockStart, Math.min(region.durationBeats, blockStart + 4));
                      }}
                      className="flex-1 relative bg-[#090A0C] cursor-crosshair overflow-hidden"
                    >
                      <svg viewBox="0 0 220 32" preserveAspectRatio="none" className="w-full h-full opacity-45">
                        {take.peaks.map((p, idx) => (
                          <rect
                            key={idx}
                            x={idx}
                            y={16 - p * 14}
                            width={0.75}
                            height={Math.max(1, p * 28)}
                            fill={take.color}
                          />
                        ))}
                      </svg>
                      {activeSegs.map((seg) => (
                        <div
                          key={seg.id}
                          style={{
                            left: `${(seg.startBeat / region.durationBeats) * 100}%`,
                            width: `${((seg.endBeat - seg.startBeat) / region.durationBeats) * 100}%`,
                            backgroundColor: `${take.color}32`,
                            borderColor: take.color,
                          }}
                          className="absolute top-0 bottom-0 border-x border-y pointer-events-none"
                        />
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
