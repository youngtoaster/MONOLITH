import type { AudioTrimSource, TimelineRegion } from '../types/daw';

const EPS = 1e-9;

// Every item here lives in clip-local coordinates. The WAV itself is never
// sliced: the native renderer adds the clip offset (and any per-take lead).
export function audioWindow(clip: Pick<TimelineRegion,
  'kind' | 'durationBeats' | 'muted' | 'peaks' | 'transients' | 'activeGates' | 'takeFolder' | 'trimmedAudio'>,
  from: number, to: number): Partial<TimelineRegion> {
  if (clip.kind !== 'audio') return {};
  const peaks = (source: number[]) => {
    const scale = source.length / clip.durationBeats;
    const first = Math.floor(from * scale + EPS);
    const last = Math.ceil(to * scale - EPS);
    if (first < 0 || last > source.length) {
      // A legacy slip can reveal material beyond the stored preview. Avoid
      // stretching the visible waveform, or allocating a bucket per beat.
      const count = Math.max(2, source.length);
      // Keep short attacks even when a whole one-shot is shorter than a bin.
      const width = (to - from) * scale / count;
      return Array.from({ length: count }, (_, i) => {
        const a = Math.max(0, Math.floor(from * scale + i * width + EPS));
        const b = Math.min(source.length, Math.ceil(from * scale + (i + 1) * width - EPS));
        let max = 0;
        for (let j = a; j < b; j++) max = Math.max(max, source[j]);
        return max;
      });
    }
    const visible = source.slice(first, last);
    // The canvas needs two vertices. Never borrow a peak from the other side.
    return visible.length === 1 ? [visible[0], visible[0]] : visible;
  };
  const markers = (source: number[]) => source
    .filter(beat => beat >= from && beat < to)
    .map(beat => beat - from);
  const folder = clip.takeFolder;
  const takeFolder = folder && {
    ...folder,
    takes: folder.takes.map(take => ({
      ...take, peaks: peaks(take.peaks), transients: markers(take.transients),
    })),
    segments: folder.segments
      .filter(segment => segment.endBeat > from && segment.startBeat < to)
      .map(segment => ({
        ...segment,
        startBeat: Math.max(0, segment.startBeat - from),
        endBeat: Math.min(segment.endBeat, to) - from,
      })),
  };
  const activeGates = clip.activeGates
    ?.filter(([start, end]) => end > from && start < to)
    .map(([start, end]): [number, number] => [Math.max(0, start - from), Math.min(end, to) - from]);
  return {
    takeFolder, activeGates, trimmedAudio: undefined,
    peaks: clip.peaks && peaks(clip.peaks),
    transients: clip.transients && markers(clip.transients),
    // No gates means bypass in the engine. A phrase that was entirely
    // silenced must not suddenly play when the clip is split.
    muted: clip.muted || !!((clip.activeGates?.length || clip.trimmedAudio?.activeGates?.length) && !activeGates?.length),
  };
}

// Dragging before sample zero used to slide the entire recording earlier.
// Keep the opposite edge exact even if the WAV ends between grid divisions.
export function audioTrimBounds(clip: TimelineRegion, edge: 'left' | 'right',
  resolved: { startBeat: number; durationBeats: number }, siblings: TimelineRegion[]) {
  if (clip.kind !== 'audio') return resolved;
  const originalEnd = clip.startBeat + clip.durationBeats;
  const fullStart = clip.startBeat - (clip.trimmedAudio?.windowStartBeat ?? 0);
  const fullEnd = fullStart + (clip.trimmedAudio?.durationBeats ?? clip.durationBeats);
  if (edge === 'left') {
    const start = resolved.startBeat;
    let startBeat = Math.abs(start - fullStart) <= 0.005 + EPS ? fullStart : start;
    startBeat = Math.max(0, clip.startBeat - clip.offsetBeats, startBeat);
    for (const other of siblings) {
      const end = other.startBeat + other.durationBeats;
      if (other.id !== clip.id && end <= clip.startBeat + EPS) startBeat = Math.max(startBeat, end);
    }
    return { startBeat, durationBeats: originalEnd - startBeat };
  }
  let end = resolved.startBeat + resolved.durationBeats;
  if (Math.abs(end - fullEnd) <= 0.005 + EPS) end = fullEnd;
  for (const other of siblings) {
    if (other.id !== clip.id && other.startBeat >= originalEnd - EPS) end = Math.min(end, other.startBeat);
  }
  return { startBeat: clip.startBeat, durationBeats: end - clip.startBeat };
}

export function trimAudioContent(clip: TimelineRegion, shift: number, duration: number): Partial<TimelineRegion> {
  if (clip.kind !== 'audio') return {};
  const source: AudioTrimSource = clip.trimmedAudio ?? {
    windowStartBeat: 0, durationBeats: clip.durationBeats, offsetBeats: clip.offsetBeats,
    peaks: clip.peaks, transients: clip.transients, activeGates: clip.activeGates, takeFolder: clip.takeFolder,
  };
  const start = source.windowStartBeat + shift;
  const folder = source.takeFolder && clip.takeFolder
    ? { ...source.takeFolder, expanded: clip.takeFolder.expanded } : source.takeFolder;
  if (Math.abs(start) < EPS && Math.abs(duration - source.durationBeats) < EPS) {
    return {
      durationBeats: source.durationBeats, offsetBeats: source.offsetBeats, trimmedAudio: undefined,
      takeFolder: folder, peaks: source.peaks, transients: source.transients, activeGates: source.activeGates,
    };
  }
  return {
    ...audioWindow({ ...clip, ...source, takeFolder: folder }, start, start + duration),
    offsetBeats: Math.max(0, source.offsetBeats + start),
    // A gated-out window is silent in the engine, not permanently muted in the document.
    muted: clip.muted,
    trimmedAudio: { ...source, windowStartBeat: start },
  };
}

// Re-gating a cropped phrase must not bypass the old gate everywhere else.
export function updateTrimmedGates(clip: TimelineRegion, gates: [number, number][], threshold: number) {
  const source = clip.trimmedAudio;
  if (!source) return undefined;
  const start = source.windowStartBeat;
  const end = start + clip.durationBeats;
  const previous = source.activeGates?.length ? source.activeGates : [[0, source.durationBeats]];
  const activeGates: [number, number][] = [];
  for (const [a, b] of previous) {
    if (a < start) activeGates.push([a, Math.min(b, start)]);
    if (b > end) activeGates.push([Math.max(a, end), b]);
  }
  for (const [a, b] of gates) activeGates.push([start + a, start + b]);
  activeGates.sort(([a], [b]) => a - b);
  const peaks = source.peaks?.map((v, i, values) => {
    const beat = i * source.durationBeats / values.length;
    return beat >= start && beat < end && v < threshold ? 0.008 : v;
  });
  return { ...source, peaks, activeGates };
}
