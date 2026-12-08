import React, { useEffect, useRef, useState } from 'react';
import { Activity, Layers, RotateCcw, Scissors, SlidersHorizontal, ZoomIn, ZoomOut } from 'lucide-react';
import { engineBridge } from '../engine/tauriBridge';
import { useDawStore } from '../store/useDawStore';
import type { RegionWaveformDetail } from '../types/daw';
import { clamp, computeStripSilenceSegments, formatDb } from '../utils/dawMath';
import { buildWaveformSvgPath, drawWaveformEnvelope } from '../utils/waveformRenderer';

export const WaveformEditor: React.FC = () => {
  const regions = useDawStore((s) => s.regions);
  const selectedRegionId = useDawStore((s) => s.selectedRegionId);
  const bpm = useDawStore((s) => s.bpm);
  const currentBundleDir = useDawStore((s) => s.currentBundleDir);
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
  const [waveZoom, setWaveZoom] = useState(1);
  const [viewCenter, setViewCenter] = useState(0.5);
  const [waveDetail, setWaveDetail] = useState<RegionWaveformDetail | null>(null);
  const [livePlayheadBeat, setLivePlayheadBeat] = useState(() =>
    engineBridge.getLatestFrame().playheadBeats
  );
  const swipeRef = useRef<{ takeId: string; startBeat: number } | null>(null);
  const mainCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const viewSpan = 1 / clamp(waveZoom, 1, 32);
  const halfSpan = viewSpan / 2;
  const clampedCenter = clamp(viewCenter, halfSpan, 1 - halfSpan);
  const viewStart = clamp(clampedCenter - halfSpan, 0, 1 - viewSpan);
  const viewEnd = clamp(viewStart + viewSpan, viewSpan, 1);

  useEffect(() => {
    if (region?.stripSilenceThresholdDb !== undefined) {
      setStripThresh(region.stripSilenceThresholdDb);
    }
  }, [region?.id, region?.stripSilenceThresholdDb]);

  // Reset zoom window when switching to a different audio clip
  useEffect(() => {
    setWaveZoom(1);
    setViewCenter(0.5);
    setWaveDetail(null);
  }, [region?.id]);

  // Keep live playhead synced cleanly during playback/scrubbing
  useEffect(() => {
    setLivePlayheadBeat(engineBridge.getLatestFrame().playheadBeats);
    return engineBridge.subscribe((frame) => {
      setLivePlayheadBeat(frame.playheadBeats);
    });
  }, []);

  // Fetch high-resolution signed PCM min/max/RMS envelope from Rust audio cache
  useEffect(() => {
    if (!region) {
      setWaveDetail(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void engineBridge
        .getRegionWaveform(region, bpm, currentBundleDir, 1800, viewStart, viewEnd)
        .then((detail) => {
          if (!cancelled) setWaveDetail(detail);
        })
        .catch(() => {
          if (!cancelled) setWaveDetail(null);
        });
    }, waveZoom === 1 ? 0 : 45);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    region?.id,
    region?.wavPath,
    region?.offsetBeats,
    region?.durationBeats,
    bpm,
    currentBundleDir,
    viewStart,
    viewEnd,
    waveZoom,
  ]);

  useEffect(() => {
    const canvas = mainCanvasRef.current;
    if (!canvas || !region) return;
    if (!waveDetail && (!region.peaks || region.peaks.length === 0)) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.clientWidth || 900;
    const h = canvas.clientHeight || 160;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#07080A';
    ctx.fillRect(0, 0, w, h);

    // Beat grid lines mapped to the visible zoom window
    const beats = Math.max(0.25, region.durationBeats);
    const beatMin = viewStart * beats;
    const beatMax = viewEnd * beats;
    const gridStep = viewSpan <= 0.16 ? 0.25 : viewSpan <= 0.45 ? 0.5 : 1;
    const firstBeat = Math.floor(beatMin / gridStep) * gridStep;

    for (let b = firstBeat; b <= beatMax + 0.0001; b += gridStep) {
      const ratio = (b - beatMin) / Math.max(0.001, beatMax - beatMin);
      if (ratio < 0 || ratio > 1) continue;
      const x = ratio * w;
      const isBar = Math.abs(b % 4) < 0.001;
      const isWholeBeat = Math.abs(b % 1) < 0.001;
      ctx.strokeStyle = isBar
        ? 'rgba(255,255,255,0.11)'
        : isWholeBeat
          ? 'rgba(255,255,255,0.05)'
          : 'rgba(255,255,255,0.024)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();

      if (isWholeBeat) {
        ctx.fillStyle = isBar ? 'rgba(229, 232, 238, 0.45)' : 'rgba(140, 148, 164, 0.35)';
        ctx.font = '10px ui-monospace, monospace';
        ctx.fillText(`${Math.round(b) + 1}`, x + 3, 11);
      }
    }

    const midY = h / 2;

    // Strip silence threshold preview bands
    if (previewSilence) {
      const threshLin = Math.pow(10, stripThresh / 20);
      const ty = threshLin * (h * 0.45);
      ctx.fillStyle = 'rgba(229, 154, 60, 0.09)';
      ctx.fillRect(0, midY - ty, w, ty * 2);
      ctx.strokeStyle = 'rgba(229, 154, 60, 0.65)';
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(0, midY - ty);
      ctx.lineTo(w, midY - ty);
      ctx.moveTo(0, midY + ty);
      ctx.lineTo(w, midY + ty);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Continuous asymmetric signed audio waveform + RMS inner core
    drawWaveformEnvelope({
      ctx,
      width: w,
      height: h,
      durationBeats: beats,
      clipGainDb: region.clipGainDb,
      fadeInBeats: region.fadeInBeats,
      fadeOutBeats: region.fadeOutBeats,
      baseColor: region.color,
      detail: waveDetail,
      fallbackPeaks: region.peaks,
      viewStartRatio: viewStart,
      viewEndRatio: viewEnd,
      selected: true,
      showDbGrid: true,
      segmentColorAtBeat: region.takeFolder
        ? (beatPos) => {
            const seg = region.takeFolder!.segments.find(
              (s) => beatPos >= s.startBeat && beatPos <= s.endBeat
            );
            return region.takeFolder!.takes.find((t) => t.id === seg?.takeId)?.color ?? region.color;
          }
        : undefined,
    });

    // Transient detection markers mapped to visible window
    if (showTransients && region.transients) {
      ctx.strokeStyle = 'rgba(241, 242, 244, 0.28)';
      ctx.lineWidth = 1;
      for (const tb of region.transients) {
        const beatPos = tb <= 1 && beats > 1.5 ? tb * beats : tb;
        if (beatPos < beatMin || beatPos > beatMax) continue;
        const tx = ((beatPos - beatMin) / Math.max(0.001, beatMax - beatMin)) * w;
        ctx.beginPath();
        ctx.moveTo(tx, 0);
        ctx.lineTo(tx, h);
        ctx.stroke();
        ctx.fillStyle = '#38B2C4';
        ctx.fillRect(tx - 2, 0, 4, 4);
      }
    }

    // Fade curves mapped to visible window
    if (region.fadeInBeats > 0 && region.fadeInBeats > beatMin) {
      const fwEnd = clamp((region.fadeInBeats - beatMin) / (beatMax - beatMin), 0, 1) * w;
      ctx.strokeStyle = '#E59A3C';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(0, h);
      ctx.quadraticCurveTo(fwEnd * 0.35, h * 0.15, fwEnd, 0);
      ctx.stroke();
    }
    if (region.fadeOutBeats > 0 && beats - region.fadeOutBeats < beatMax) {
      const fadeStartBeat = beats - region.fadeOutBeats;
      const fxStart = clamp((fadeStartBeat - beatMin) / (beatMax - beatMin), 0, 1) * w;
      ctx.strokeStyle = '#E59A3C';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(fxStart, 0);
      ctx.quadraticCurveTo(fxStart + (w - fxStart) * 0.65, h * 0.15, w, h);
      ctx.stroke();
    }

    // Live transport playhead tracker across the inspected waveform
    const relBeat = livePlayheadBeat - region.startBeat;
    if (relBeat >= beatMin && relBeat <= beatMax) {
      const px = ((relBeat - beatMin) / Math.max(0.001, beatMax - beatMin)) * w;
      ctx.strokeStyle = '#F5B056';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, h);
      ctx.stroke();
      ctx.fillStyle = '#F5B056';
      ctx.beginPath();
      ctx.moveTo(px - 4, 0);
      ctx.lineTo(px + 4, 0);
      ctx.lineTo(px, 6);
      ctx.closePath();
      ctx.fill();
    }
  }, [
    region,
    waveDetail,
    showTransients,
    previewSilence,
    stripThresh,
    viewStart,
    viewEnd,
    viewSpan,
    livePlayheadBeat,
  ]);

  if (!region) {
    return (
      <div className="h-full flex items-center justify-center text-[12px] text-studio-muted">
        Select an audio region on the timeline to inspect its waveform or vocal Take Folder.
      </div>
    );
  }

  const detectedPhraseCount = region.peaks
    ? computeStripSilenceSegments(region.peaks, region.durationBeats, stripThresh, 0.5).length
    : 0;

  return (
    <div className="h-full flex flex-col bg-studio-base overflow-hidden" data-testid="waveform-editor">
      {/* Waveform & Vocal Cleanup Toolbar */}
      <div className="h-[34px] bg-studio-surface border-b border-white/[0.06] px-3 flex items-center justify-between gap-2 shrink-0 overflow-x-auto">
        <div className="flex items-center gap-2 shrink-0">
          <select
            aria-label="Select audio region to edit"
            value={region.id}
            onChange={(e) => selectRegion(e.target.value)}
            className="hw-well h-6 border border-white/[0.07] rounded-[4px] text-[10.5px] text-studio-ink px-2 max-w-[215px]"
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
                : 'hw-well text-studio-muted hover:text-white'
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
        <div className="flex items-center gap-3 text-[9.5px] text-studio-muted shrink-0">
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
            <span className="font-mono tabular-nums text-studio-ink w-8">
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
              className="hw-keycap h-6 px-2.5 flex items-center gap-1 text-[10px] font-medium border border-white/[0.07] rounded-[4px] text-studio-ink active:scale-[0.97] transition-colors whitespace-nowrap"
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
        <div className="border border-white/[0.07] rounded-[6px] overflow-hidden bg-[#07080A] shrink-0">
          <div className="h-[26px] px-2.5 bg-studio-surface border-b border-white/[0.06] flex items-center justify-between gap-2 text-[10px]">
            <div className="flex items-center gap-2 min-w-0">
              <span className="font-medium text-studio-ink truncate">
                {region.takeFolder ? `Active Composite — ${region.takeFolder.activeCompName}` : region.name}
              </span>
              {waveDetail && (
                <span className="font-mono text-[9.5px] text-[#38B2C4] shrink-0">
                  {Math.round(waveDetail.sampleRate / 1000)}kHz Signed PCM
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className="font-mono tabular-nums text-studio-muted hidden sm:inline">
                Slip {region.offsetBeats.toFixed(2)} b
              </span>
              {waveZoom > 1 && (
                <input
                  type="range"
                  aria-label="Waveform pan position"
                  min={halfSpan}
                  max={1 - halfSpan}
                  step={0.002}
                  value={clampedCenter}
                  onChange={(e) => setViewCenter(parseFloat(e.target.value))}
                  className="mono-slider w-24"
                />
              )}
              <div className="flex items-center gap-1 hw-well px-1.5 py-0.5 rounded-[4px] border border-white/[0.07]">
                <button
                  type="button"
                  title="Zoom out waveform"
                  onClick={() => setWaveZoom((z) => clamp(z / 1.5, 1, 32))}
                  disabled={waveZoom <= 1}
                  className="p-0.5 text-studio-muted hover:text-white disabled:opacity-35"
                >
                  <ZoomOut className="w-3 h-3" />
                </button>
                <span className="font-mono tabular-nums text-[9.5px] text-[#E5E7EE] w-8 text-center">
                  {waveZoom.toFixed(waveZoom >= 10 ? 0 : 1)}x
                </span>
                <button
                  type="button"
                  title="Zoom in waveform"
                  onClick={() => setWaveZoom((z) => clamp(z * 1.5, 1, 32))}
                  disabled={waveZoom >= 32}
                  className="p-0.5 text-studio-muted hover:text-white disabled:opacity-35"
                >
                  <ZoomIn className="w-3 h-3" />
                </button>
                {waveZoom > 1 && (
                  <button
                    type="button"
                    title="Reset zoom to fit clip"
                    onClick={() => {
                      setWaveZoom(1);
                      setViewCenter(0.5);
                    }}
                    className="p-0.5 text-[#38B2C4] hover:text-white ml-0.5"
                  >
                    <RotateCcw className="w-2.5 h-2.5" />
                  </button>
                )}
              </div>
            </div>
          </div>
          <div
            data-keep-dark="true"
            className={`${region.takeFolder ? 'h-[82px]' : 'h-[220px]'} bg-[#07080A]`}
          >
            <canvas
              ref={mainCanvasRef}
              title="Click to seek inside clip · Scroll wheel with Ctrl/Shift to zoom"
              onWheel={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const pointerNorm = clamp((e.clientX - rect.left) / rect.width, 0, 1);
                const anchorRatio = viewStart + pointerNorm * viewSpan;
                if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && waveZoom > 1) {
                  e.preventDefault();
                  const deltaPan = (e.deltaX / rect.width) * viewSpan;
                  setViewCenter(clamp(clampedCenter + deltaPan, halfSpan, 1 - halfSpan));
                } else if (Math.abs(e.deltaY) > 0) {
                  e.preventDefault();
                  const nextZoom = clamp(
                    e.deltaY < 0 ? waveZoom * 1.35 : waveZoom / 1.35,
                    1,
                    32
                  );
                  const nextSpan = 1 / nextZoom;
                  const nextCenter = anchorRatio - (pointerNorm - 0.5) * nextSpan;
                  setWaveZoom(nextZoom);
                  setViewCenter(clamp(nextCenter, nextSpan / 2, 1 - nextSpan / 2));
                }
              }}
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const ratio = clamp((e.clientX - rect.left) / rect.width, 0, 1);
                const clipRatio = viewStart + ratio * viewSpan;
                engineBridge.setPlayheadBeats(region.startBeat + clipRatio * region.durationBeats);
              }}
              className="w-full h-full block cursor-pointer"
            />
          </div>
        </div>

        {/* Take Folders (Swipe-to-Comp) */}
        {region.takeFolder && (
          <div
            className="border border-white/[0.07] rounded-[6px] overflow-hidden bg-studio-surface flex flex-col"
            data-testid="take-folder-comp"
          >
            <div className="h-[24px] px-3 bg-[#15171C] border-b border-white/[0.06] flex items-center justify-between text-[10px]">
              <div className="flex items-center gap-1.5 text-[#F2B15B] font-medium">
                <Layers className="w-3 h-3" />
                <span>Take Folder — Quick Swipe Comping ({region.takeFolder.takes.length} Takes)</span>
              </div>
              <span className="text-[9.5px] text-studio-muted">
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
                    <span className="text-studio-muted">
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
                      className="text-studio-ink hover:text-[#F2B15B] truncate ml-1 transition-colors"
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
                    <div className="w-[164px] shrink-0 px-2.5 bg-studio-surface border-r border-white/[0.06] flex items-center justify-between gap-1">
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
                      className="flex-1 relative bg-studio-base cursor-crosshair overflow-hidden"
                    >
                      <svg viewBox="0 0 220 32" preserveAspectRatio="none" className="w-full h-full opacity-55">
                        <path
                          d={buildWaveformSvgPath(take.peaks, 220, 32)}
                          fill={take.color}
                          fillOpacity={0.38}
                          stroke={take.color}
                          strokeWidth={0.65}
                        />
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
