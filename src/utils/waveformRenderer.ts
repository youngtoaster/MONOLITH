import type { RegionWaveformDetail } from '../types/daw';
import { clamp } from './dawMath';

export interface WaveformDrawOptions {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  durationBeats: number;
  clipGainDb: number;
  fadeInBeats: number;
  fadeOutBeats: number;
  fadeInMode?: import('../types/daw').TimelineRegion['fadeInMode'];
  fadeOutMode?: import('../types/daw').TimelineRegion['fadeOutMode'];
  fadeInCurve?: number;
  fadeOutCurve?: number;
  baseColor: string;
  detail?: RegionWaveformDetail | null;
  fallbackPeaks?: number[];
  viewStartRatio?: number;
  viewEndRatio?: number;
  selected?: boolean;
  reversed?: boolean;
  showDbGrid?: boolean;
  highContrastClip?: boolean;
  verticalScale?: number;
  sampleColumns?: number;
  segmentColorAtBeat?: (beatPos: number) => string;
}

function hexToRgb(hex: string): [number, number, number] {
  const cleaned = hex.trim().replace('#', '');
  if (cleaned.length === 3) {
    const r = parseInt(cleaned[0] + cleaned[0], 16);
    const g = parseInt(cleaned[1] + cleaned[1], 16);
    const b = parseInt(cleaned[2] + cleaned[2], 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b];
  } else if (cleaned.length >= 6) {
    const r = parseInt(cleaned.slice(0, 2), 16);
    const g = parseInt(cleaned.slice(2, 4), 16);
    const b = parseInt(cleaned.slice(4, 6), 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b];
  }
  return [56, 178, 196];
}

function computeFadeGain(
  beatPos: number,
  durationBeats: number,
  fadeInBeats: number,
  fadeOutBeats: number,
  inCurve = 0, outCurve = 0, inMode = "level", outMode = "level"
): number {
  let mult = 1;
  if (fadeInBeats > 0 && beatPos < fadeInBeats) {
    const t = clamp(beatPos / fadeInBeats, 0, 1);
    const g = t ** (2 ** inCurve);
    mult *= inMode === "speed" ? 1 : inMode === "sCurve" ? g*g*(3-2*g) : g;
  }
  if (fadeOutBeats > 0 && beatPos > durationBeats - fadeOutBeats) {
    const t = clamp((durationBeats - beatPos) / fadeOutBeats, 0, 1);
    const g = t ** (2 ** outCurve);
    mult *= outMode === "speed" ? 1 : outMode === "sCurve" ? g*g*(3-2*g) : g;
  }
  return mult;
}

/**
 * Draws a continuous bipolar audio waveform silhouette with an inner RMS energy body core.
 * Eliminates blocky vertical bar artifacts in both the Waveform Editor and Arrange Timeline.
 */
export function drawWaveformEnvelope(opts: WaveformDrawOptions): void {
  const {
    ctx,
    width: w,
    height: h,
    durationBeats,
    clipGainDb,
    fadeInBeats,
    fadeOutBeats,
    baseColor,
    detail,
    fallbackPeaks,
    viewStartRatio = 0,
    viewEndRatio = 1,
    selected = false,
    showDbGrid = false,
    highContrastClip = false,
    verticalScale = 1,
    sampleColumns,
    segmentColorAtBeat,
  } = opts;

  if (w <= 4 || h <= 4) return;

  const midY = h / 2;
  const maxHalfH = h * 0.45;
  const beats = Math.max(0.1, durationBeats);
  const vStart = clamp(viewStartRatio, 0, 0.995);
  const vEnd = clamp(viewEndRatio, vStart + 0.002, 1);
  const gainLin = clamp(Math.pow(10, clipGainDb / 20) * clamp(verticalScale, 0.5, 2.5), 0.12, 3.2);

  if (showDbGrid) {
    const dbLevels = [0.5, 0.25]; // -6 dB, -12 dB
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.045)';
    ctx.lineWidth = 1;
    for (const lvl of dbLevels) {
      const dy = lvl * maxHalfH;
      ctx.beginPath();
      ctx.moveTo(0, midY - dy);
      ctx.lineTo(w, midY - dy);
      ctx.moveTo(0, midY + dy);
      ctx.lineTo(w, midY + dy);
      ctx.stroke();
    }
  }

  // Zero-crossing baseline
  ctx.strokeStyle = showDbGrid ? 'rgba(255, 255, 255, 0.14)' : 'rgba(255, 255, 255, 0.09)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, midY);
  ctx.lineTo(w, midY);
  ctx.stroke();

  const hasDetail = detail && detail.maxPeaks.length >= 2 && detail.minPeaks.length >= 2;
  const hasFallback = fallbackPeaks && fallbackPeaks.length >= 2;
  if (!hasDetail && !hasFallback) return;

  const targetCount = sampleColumns
    ? Math.min(Math.max(48, Math.round(sampleColumns)), 3072)
    : Math.min(Math.max(48, Math.round(w * 1.5)), 2048);
  const xs = new Float32Array(targetCount);
  const topY = new Float32Array(targetCount);
  const botY = new Float32Array(targetCount);
  const rmsTopY = new Float32Array(targetCount);
  const rmsBotY = new Float32Array(targetCount);
  const colors: string[] = new Array(targetCount);
  const clipIndices: number[] = [];

  for (let i = 0; i < targetCount; i++) {
    const normX = targetCount === 1 ? 0 : i / (targetCount - 1);
    const clipRatio = vStart + normX * (vEnd - vStart);
    const beatPos = clipRatio * beats;
    const fade = computeFadeGain(beatPos, beats, fadeInBeats, fadeOutBeats, opts.fadeInCurve, opts.fadeOutCurve,opts.fadeInMode,opts.fadeOutMode);
    const sampleNormX = opts.reversed ? 1 - normX : normX;
    const sampleRatio = opts.reversed ? 1 - clipRatio : clipRatio;

    let maxV: number;
    let minV: number;
    let rmsV: number;

    if (hasDetail) {
      // Sample detail arrays linearly across [0..detail.length - 1]
      const arrLen = detail.maxPeaks.length;
      const pos = sampleNormX * (arrLen - 1);
      const i0 = Math.floor(pos);
      const i1 = Math.min(arrLen - 1, i0 + 1);
      const frac = pos - i0;
      maxV = detail.maxPeaks[i0] * (1 - frac) + detail.maxPeaks[i1] * frac;
      minV = detail.minPeaks[i0] * (1 - frac) + detail.minPeaks[i1] * frac;
      rmsV = detail.rmsPeaks[i0] * (1 - frac) + detail.rmsPeaks[i1] * frac;
    } else {
      const src = fallbackPeaks!;
      const pos = sampleRatio * (src.length - 1);
      const i0 = Math.floor(pos);
      const i1 = Math.min(src.length - 1, i0 + 1);
      const frac = pos - i0;
      const amp = src[i0] * (1 - frac) + src[i1] * frac;
      maxV = amp;
      minV = -amp;
      rmsV = amp * 0.54;
    }

    const scaledPos = clamp(maxV * gainLin * fade, 0, 1.05);
    const scaledNeg = clamp(Math.abs(minV) * gainLin * fade, 0, 1.05);
    const scaledRms = clamp(rmsV * gainLin * fade, 0, Math.max(scaledPos, scaledNeg));

    if (scaledPos >= 0.985 || scaledNeg >= 0.985) {
      clipIndices.push(i);
    }

    xs[i] = normX * w;
    topY[i] = midY - Math.max(0.45, Math.min(1, scaledPos) * maxHalfH);
    botY[i] = midY + Math.max(0.45, Math.min(1, scaledNeg) * maxHalfH);
    rmsTopY[i] = midY - Math.max(0.3, Math.min(1, scaledRms) * maxHalfH);
    rmsBotY[i] = midY + Math.max(0.3, Math.min(1, scaledRms) * maxHalfH);
    colors[i] = segmentColorAtBeat ? segmentColorAtBeat(beatPos) : baseColor;
  }

  // Group contiguous color runs so standard single-color clips draw in 2 single canvas paths
  let runStart = 0;
  while (runStart < targetCount) {
    const segColor = colors[runStart];
    let runEnd = runStart + 1;
    while (runEnd < targetCount && colors[runEnd] === segColor) {
      runEnd++;
    }
    const endIdx = Math.min(targetCount - 1, runEnd); // overlap 1 vertex cleanly for continuous joins
    const [r, g, b] = highContrastClip
      ? selected
        ? [255, 255, 255]
        : [228, 234, 244]
      : hexToRgb(segColor);

    // 1) Outer peak envelope polygon
    const peakGrad = ctx.createLinearGradient(0, midY - maxHalfH, 0, midY + maxHalfH);
    if (highContrastClip) {
      peakGrad.addColorStop(0, selected ? 'rgba(255,255,255,0.44)' : 'rgba(232,238,246,0.34)');
      peakGrad.addColorStop(0.5, selected ? 'rgba(255,255,255,0.20)' : 'rgba(216,222,232,0.16)');
      peakGrad.addColorStop(1, selected ? 'rgba(255,255,255,0.44)' : 'rgba(232,238,246,0.34)');
    } else {
      peakGrad.addColorStop(0, `rgba(${r}, ${g}, ${b}, 0.42)`);
      peakGrad.addColorStop(0.5, `rgba(${r}, ${g}, ${b}, 0.16)`);
      peakGrad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0.42)`);
    }

    ctx.beginPath();
    ctx.moveTo(xs[runStart], topY[runStart]);
    for (let i = runStart + 1; i <= endIdx; i++) {
      ctx.lineTo(xs[i], topY[i]);
    }
    for (let i = endIdx; i >= runStart; i--) {
      ctx.lineTo(xs[i], botY[i]);
    }
    ctx.closePath();
    ctx.fillStyle = peakGrad;
    ctx.fill();

    // 2) Inner dense RMS body polygon
    ctx.beginPath();
    ctx.moveTo(xs[runStart], rmsTopY[runStart]);
    for (let i = runStart + 1; i <= endIdx; i++) {
      ctx.lineTo(xs[i], rmsTopY[i]);
    }
    for (let i = endIdx; i >= runStart; i--) {
      ctx.lineTo(xs[i], rmsBotY[i]);
    }
    ctx.closePath();
    ctx.fillStyle = highContrastClip
      ? selected
        ? 'rgba(255,255,255,0.88)'
        : 'rgba(232,238,246,0.72)'
      : `rgba(${r}, ${g}, ${b}, 0.78)`;
    ctx.fill();

    // 3) Crisp upper & lower silhouette outlines
    ctx.strokeStyle = highContrastClip
      ? selected
        ? 'rgba(255,255,255,0.96)'
        : 'rgba(240,244,250,0.85)'
      : `rgba(${Math.min(255, r + 42)}, ${Math.min(255, g + 42)}, ${Math.min(255, b + 42)}, 0.92)`;
    ctx.lineWidth = highContrastClip ? 0.85 : 1.05;
    ctx.beginPath();
    ctx.moveTo(xs[runStart], topY[runStart]);
    for (let i = runStart + 1; i <= endIdx; i++) {
      ctx.lineTo(xs[i], topY[i]);
    }
    ctx.moveTo(xs[runStart], botY[runStart]);
    for (let i = runStart + 1; i <= endIdx; i++) {
      ctx.lineTo(xs[i], botY[i]);
    }
    ctx.stroke();

    runStart = runEnd;
  }

  // Highlight hot peaks near 0 dBFS in the dedicated Waveform Editor
  if (showDbGrid && clipIndices.length > 0) {
    ctx.fillStyle = 'rgba(248, 113, 113, 0.85)';
    for (let k = 0; k < clipIndices.length; k += 2) {
      const idx = clipIndices[k];
      ctx.fillRect(xs[idx] - 0.5, topY[idx] - 1, 1.5, 2.5);
    }
  }
}

/**
 * Generates a closed SVG polygon path string for compact take-folder preview lanes.
 */
export function buildWaveformSvgPath(peaks: number[], w: number, h: number): string {
  if (!peaks || peaks.length < 2) {
    return `M0,${h / 2} L${w},${h / 2}`;
  }
  const midY = h / 2;
  const maxAmp = h * 0.44;
  const count = peaks.length;
  const upper: string[] = [];
  const lower: string[] = [];
  for (let i = 0; i < count; i++) {
    const x = ((i / (count - 1)) * w).toFixed(2);
    const amp = Math.max(0.5, clamp(peaks[i], 0, 1) * maxAmp);
    upper.push(`${i === 0 ? 'M' : 'L'}${x},${(midY - amp).toFixed(2)}`);
    lower.unshift(`L${x},${(midY + amp).toFixed(2)}`);
  }
  return `${upper.join(' ')} ${lower.join(' ')} Z`;
}

export function drawFadeEdges(ctx: CanvasRenderingContext2D, region: import('../types/daw').TimelineRegion,
  width: number, height: number, left: number, right: number) {
  for (const [start,end] of [[0,region.fadeInBeats],[region.durationBeats-region.fadeOutBeats,region.durationBeats]]) {
    const lo = Math.max(left,start), hi = Math.min(right,end);
    if (hi <= lo) continue;
    ctx.beginPath();
    for (let i=0; i<=48; i++) {
      const beat = lo+(hi-lo)*i/48;
      const gain = computeFadeGain(beat,region.durationBeats,region.fadeInBeats,region.fadeOutBeats,region.fadeInCurve,region.fadeOutCurve,region.fadeInMode,region.fadeOutMode);
      const x = width*(beat-left)/(right-left), y = height*(1-gain);
      if (i===0) ctx.moveTo(x,y); else ctx.lineTo(x,y);
    }
    ctx.strokeStyle='#e9ab56'; ctx.lineWidth=1.4; ctx.stroke();
  }
}
