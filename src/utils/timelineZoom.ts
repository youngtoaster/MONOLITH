import type { MidiNote } from '../types/daw';
import { clamp } from './dawMath';

export const MIN_HORIZONTAL_ZOOM = 0.125;
export const MAX_HORIZONTAL_ZOOM = 256;
export const DEFAULT_HORIZONTAL_ZOOM = 34;

export const MIN_VERTICAL_ZOOM = 0.65;
export const MAX_VERTICAL_ZOOM = 2.4;
export const DEFAULT_VERTICAL_ZOOM = 1.0;

export const MIN_TRACK_ROW_HEIGHT = 56;
export const MAX_TRACK_ROW_HEIGHT = 280;

export function clampHorizontalZoom(pxPerBeat: number): number {
  if (!Number.isFinite(pxPerBeat)) return DEFAULT_HORIZONTAL_ZOOM;
  return Math.round(clamp(pxPerBeat, MIN_HORIZONTAL_ZOOM, MAX_HORIZONTAL_ZOOM) * 1000) / 1000;
}

export function clampVerticalZoom(scale: number): number {
  if (!Number.isFinite(scale)) return DEFAULT_VERTICAL_ZOOM;
  return Math.round(clamp(scale, MIN_VERTICAL_ZOOM, MAX_VERTICAL_ZOOM) * 100) / 100;
}

export function computeScaledTrackHeight(baseHeightPx: number, verticalZoom: number): number {
  const safeBase = Number.isFinite(baseHeightPx) ? baseHeightPx : 84;
  const safeZoom = clampVerticalZoom(verticalZoom);
  return Math.round(clamp(safeBase * safeZoom, MIN_TRACK_ROW_HEIGHT, MAX_TRACK_ROW_HEIGHT));
}

export function horizontalZoomPercent(pxPerBeat: number): number {
  return Math.round((clampHorizontalZoom(pxPerBeat) / DEFAULT_HORIZONTAL_ZOOM) * 100);
}

export function verticalZoomPercent(scale: number): number {
  return Math.round(clampVerticalZoom(scale) * 100);
}

export interface WaveformScaleMetrics {
  sampleColumns: number;
  amplitudeScale: number;
  showSubBeatGrid: boolean;
  showDbGuides: boolean;
  showTransientTicks: boolean;
}

/**
 * Dynamically scales audio waveform rendering detail and vertical excursion
 * based on the current ArrangeTimeline horizontal and vertical zoom levels.
 */
export function computeWaveformScaleMetrics(
  widthPx: number,
  heightPx: number,
  zoomPxPerBeat: number,
  verticalZoom: number,
): WaveformScaleMetrics {
  const safeW = Math.max(10, widthPx);
  const safeH = Math.max(18, heightPx);
  const hZoom = clampHorizontalZoom(zoomPxPerBeat);
  const vZoom = clampVerticalZoom(verticalZoom);

  // Higher horizontal zoom unlocks denser peak sampling up to 3072 columns
  const densityMultiplier = hZoom >= 64 ? 2.2 : hZoom >= 44 ? 1.8 : 1.4;
  const sampleColumns = Math.round(clamp(safeW * densityMultiplier, 48, 3072));

  // Subtle vertical excursion boost so zooming vertically reveals quiet audio detail
  const amplitudeScale = Math.round(clamp(0.86 + (vZoom - 0.65) * 0.24, 0.86, 1.32) * 1000) / 1000;

  return {
    sampleColumns,
    amplitudeScale,
    showSubBeatGrid: hZoom >= 46 && safeW >= 80,
    showDbGuides: safeH >= 68,
    showTransientTicks: hZoom >= 50 && safeH >= 48,
  };
}

export interface MidiRegionScaleMetrics {
  minPitch: number;
  maxPitch: number;
  pitchSpan: number;
  noteHeightPx: number;
  minNoteWidthPx: number;
  showPitchGrid: boolean;
  showVelocityShading: boolean;
  showNoteOutlines: boolean;
}

/**
 * Dynamically scales MIDI region note geometry and visual detail
 * based on the current ArrangeTimeline horizontal and vertical zoom levels.
 */
export function computeMidiRegionScaleMetrics(
  notes: MidiNote[],
  widthPx: number,
  heightPx: number,
  zoomPxPerBeat: number,
  verticalZoom: number,
): MidiRegionScaleMetrics {
  const safeW = Math.max(10, widthPx);
  const safeH = Math.max(18, heightPx);
  const hZoom = clampHorizontalZoom(zoomPxPerBeat);
  const vZoom = clampVerticalZoom(verticalZoom);

  if (!notes.length) {
    return {
      minPitch: 48,
      maxPitch: 72,
      pitchSpan: 24,
      noteHeightPx: 3,
      minNoteWidthPx: 2.5,
      showPitchGrid: safeH >= 64,
      showVelocityShading: safeH >= 44,
      showNoteOutlines: hZoom >= 42 && safeH >= 56,
    };
  }

  let lo = Infinity;
  let hi = -Infinity;
  for (const n of notes) {
    if (n.pitch < lo) lo = n.pitch;
    if (n.pitch > hi) hi = n.pitch;
  }
  const pad = vZoom >= 1.5 ? 1 : 2;
  const minPitch = lo - pad;
  const maxPitch = hi + pad;
  const pitchSpan = Math.max(6, maxPitch - minPitch);

  const usableH = Math.max(10, safeH - 6);
  const baseNoteH = (usableH / pitchSpan) * clamp(0.75 + vZoom * 0.22, 0.85, 1.35);
  const noteHeightPx = Math.round(clamp(baseNoteH, 2.2, Math.min(18, usableH * 0.35)) * 10) / 10;
  const minNoteWidthPx = hZoom >= 60 ? 4 : hZoom >= 34 ? 2.8 : 2;

  return {
    minPitch,
    maxPitch,
    pitchSpan,
    noteHeightPx,
    minNoteWidthPx,
    showPitchGrid: safeH >= 64 && safeW >= 60,
    showVelocityShading: safeH >= 44,
    showNoteOutlines: hZoom >= 42 && safeH >= 56,
  };
}
