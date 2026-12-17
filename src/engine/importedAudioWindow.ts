import type { ImportedAudioAsset, RegionWaveformDetail, TimelineRegion } from '../types/daw';
import { audioWindow } from './audioClipEdits';

// Native analysis covers the entire file and expresses onsets as fractions.
// A single WAV can be placed several times with different in/out points.
export function importedAudioWindow(
  asset: Pick<ImportedAudioAsset, 'duration_seconds' | 'peaks' | 'transients'>,
  bpm: number, offset: number, duration: number,
): Pick<TimelineRegion, 'peaks' | 'transients' | 'trimmedAudio' | 'sourceDurationSeconds'> {
  const measured = asset.duration_seconds * bpm / 60;
  const sourceBeats = Number.isFinite(measured) && measured > 0 ? measured : offset + duration;
  const sourceDurationSeconds = sourceBeats * 60 / bpm;
  const peaks = asset.peaks ?? [];
  const transients = (asset.transients ?? [])
    .filter(t => t >= 0 && t < 1)
    .map(t => t * sourceBeats);
  if (!offset && Math.abs(sourceBeats - duration) < 1e-9) {
    return { sourceDurationSeconds, peaks, transients };
  }

  const source = { durationBeats: sourceBeats, offsetBeats: 0, peaks, transients };
  const window = audioWindow({ ...source, kind: 'audio', muted: false }, offset, offset + duration);
  return {
    sourceDurationSeconds, peaks: window.peaks, transients: window.transients,
    trimmedAudio: { ...source, windowStartBeat: offset },
  };
}

// Early native file imports stored ratios without the source duration. Keep
// their display convention, but never multiply a first-beat marker twice.
export function visibleTransients(clip: TimelineRegion): number[] {
  const beats = clip.transients ?? [];
  if (clip.wavPath && !clip.sourceDurationSeconds && !clip.takeFolder && !clip.sourceBeatId &&
      !clip.trimmedAudio && clip.durationBeats > 1.5 && beats.every(t => t >= 0 && t <= 1)) {
    return beats.map(t => t * clip.durationBeats);
  }
  return beats;
}

// Desktop returns just the frames that exist. Pad a short sample with
// silence instead of stretching the last drum hit across a whole beat.
export function placeWaveform(
  detail: RegionWaveformDetail, seconds: number, requested: number, offsetSeconds: number, sourceSeconds?: number,
): RegionWaveformDetail {
  const n = detail.maxPeaks.length;
  const tolerance = 1 / detail.sampleRate;
  if (!n || !detail.sampleRate || !(detail.durationSeconds > 0) ||
      detail.durationSeconds > requested + tolerance ||
      (sourceSeconds && offsetSeconds + detail.durationSeconds > sourceSeconds + 2 * tolerance)) {
    // Older hosts return the entire WAV for a window beyond EOF.
    throw new Error('No matching waveform slice');
  }
  if (Math.abs(detail.durationSeconds - seconds) <= tolerance) return detail;
  const width = seconds / detail.durationSeconds;
  const minPeaks = Array<number>(n).fill(0);
  const maxPeaks = Array<number>(n).fill(0);
  const rmsPeaks = Array<number>(n).fill(0);
  for (let i = 0; i < n && i * width < n; i++) {
    const start = Math.floor(i * width);
    const end = Math.min(n, Math.ceil((i + 1) * width));
    let squared = 0;
    for (let j = start; j < end; j++) {
      minPeaks[i] = Math.min(minPeaks[i], detail.minPeaks[j]);
      maxPeaks[i] = Math.max(maxPeaks[i], detail.maxPeaks[j]);
      squared += detail.rmsPeaks[j] ** 2;
    }
    rmsPeaks[i] = Math.sqrt(squared / (end - start));
  }
  return { minPeaks, maxPeaks, rmsPeaks, sampleRate: detail.sampleRate, durationSeconds: seconds };
}
