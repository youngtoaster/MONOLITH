import type { CompSegment, RegionWaveformDetail, TimelineRegion } from '../types/daw';

type Range = [start: number, end: number];

// A click selects a bar; a drag selects the beats it actually crossed.
// Quantize after sorting the endpoints so both directions sound identical.
export function compGestureRange(from: number, to: number, duration: number, beatsPerBar: number,
  mode: 'bar' | 'beat' | 'fine'): Range {
  const clamp = (beat: number) => Math.max(0, Math.min(beat, duration));
  if (mode === 'bar') {
    const last = Math.ceil(duration / beatsPerBar) - 1;
    const start = Math.min(last, Math.floor(clamp(from) / beatsPerBar)) * beatsPerBar;
    return [start, clamp(start + beatsPerBar)];
  }
  const steps = mode === 'fine' ? 4 : 1;
  const start = Math.floor(clamp(Math.min(from, to)) * steps) / steps;
  const end = Math.ceil(clamp(Math.max(from, to)) * steps) / steps;
  return [start, clamp(end)];
}

// Build the clip preview from the same half-open phrase ranges the native
// engine uses. Different passes need not have the same number of peak buckets.
function renderComp(region: TimelineRegion, segments: CompSegment[]): TimelineRegion {
  const folder = region.takeFolder!;
  const byId = new Map(folder.takes.map(take => [take.id, take]));
  const primary = folder.takes.find(take => take.wavPath === region.wavPath) ?? folder.takes[0];
  const count = folder.takes.reduce((n, take) => Math.max(n, take.peaks.length), 2);
  const peaks: number[] = [];
  let active = 0;
  for (let i = 0; i < count; i++) {
    const beat = i * region.durationBeats / count;
    while (active < segments.length && beat >= segments[active].endBeat) active++;
    const segment = segments[active];
    const take = (segment && beat >= segment.startBeat ? byId.get(segment.takeId) : primary) ?? primary;
    peaks.push(take.peaks[Math.floor(i * take.peaks.length / count)] ?? 0);
  }
  const transients = segments.flatMap(segment => (byId.get(segment.takeId) ?? primary).transients
    .filter(beat => beat >= segment.startBeat && beat < segment.endBeat));
  return { ...region, peaks, transients, takeFolder: { ...folder, segments } };
}

// Carry only the edited interval back into the untrimmed source. A phrase
// crossing the edge keeps its prior take everywhere outside the visible clip.
function keepTrimmedEdit(result: TimelineRegion, takeId: string, from: number, to: number) {
  const source = result.trimmedAudio;
  if (!source?.takeFolder) return result;
  const full = paintCompRange({ ...result, ...source, trimmedAudio: undefined }, takeId,
    source.windowStartBeat + from, source.windowStartBeat + to);
  return { ...result, trimmedAudio: {
    ...source, takeFolder: full.takeFolder, peaks: full.peaks, transients: full.transients,
  } };
}

export function switchCompTake(region: TimelineRegion, segmentId: string, takeId: string) {
  const folder = region.takeFolder;
  if (!folder?.takes.some(t => t.id === takeId)) return region;
  const current = folder.segments.find(s => s.id === segmentId);
  if (!current || current.takeId === takeId) return region;
  const result = renderComp(region, folder.segments.map(seg => seg === current ? { ...seg, takeId } : seg));
  return keepTrimmedEdit(result, takeId, current.startBeat, current.endBeat);
}

export function paintCompRange(region: TimelineRegion, takeId: string, a: number, b: number): TimelineRegion {
  const folder = region.takeFolder;
  if (!folder?.takes.some(t => t.id === takeId) || !Number.isFinite(a) || !Number.isFinite(b)) return region;
  const startBeat = Math.max(0, Math.min(a, b));
  const endBeat = Math.min(region.durationBeats, Math.max(a, b));
  if (endBeat <= startBeat) return region;
  // Repainting the same take should not split phrases or consume an undo.
  let covered = startBeat;
  for (const segment of folder.segments) {
    if (segment.endBeat <= covered) continue;
    if (segment.startBeat > covered || segment.takeId !== takeId) break;
    covered = segment.endBeat;
    if (covered >= endBeat) return region;
  }
  const segments: CompSegment[] = [];
  for (const seg of folder.segments) {
    if (seg.endBeat <= startBeat || seg.startBeat >= endBeat) {
      segments.push(seg);
      continue;
    }
    if (seg.startBeat < startBeat) segments.push({ ...seg, endBeat: startBeat });
    if (seg.endBeat > endBeat) segments.push({ ...seg, id: crypto.randomUUID(), startBeat: endBeat });
  }
  segments.push({ id: crypto.randomUUID(), startBeat, endBeat, takeId });
  const result = renderComp(region, segments.sort((x, y) => x.startBeat - y.startBeat));
  return keepTrimmedEdit(result, takeId, startBeat, endBeat);
}

type ReadWaveform = (wavPath: string, offset: number, duration: number, buckets: number) =>
  Promise<RegionWaveformDetail>;

// Fetch only the sources visible at this zoom, once per take rather than
// once per phrase. Stitch the signed lobes and RMS at the audible boundaries.
export async function readCompWaveform(region: TimelineRegion, bpm: number, from: number, to: number,
  buckets: number, read: ReadWaveform): Promise<RegionWaveformDetail> {
  const { segments, takes } = region.takeFolder!;
  const count = Math.max(32, Math.min(4096, Math.round(buckets)));
  const first = from * region.durationBeats;
  const width = (to - from) * region.durationBeats / count;
  const sources = new Map<string, { wav: string; lead: number; indices: number[] }>();
  const byId = new Map(takes.map(t => [t.id, t]));
  let phrase = 0;
  for (let i = 0; i < count; i++) {
    const beat = first + (i + 0.5) * width;
    if (region.activeGates?.length && !region.activeGates.some(([a, b]) => beat >= a && beat <= b)) continue;
    while (phrase < segments.length && beat >= segments[phrase].endBeat) phrase++;
    const seg = segments[phrase];
    const take = seg && beat >= seg.startBeat ? byId.get(seg.takeId) : undefined;
    const wav = take?.wavPath ?? region.wavPath;
    if (!wav) throw new Error('Missing take audio');
    const id = take?.id ?? '';
    const source = sources.get(id) ?? { wav, lead: take?.sourceLeadBeats ?? 0, indices: [] };
    source.indices.push(i);
    sources.set(id, source);
  }

  const minPeaks = Array<number>(count).fill(0);
  const maxPeaks = Array<number>(count).fill(0);
  const rmsPeaks = Array<number>(count).fill(0);
  let sampleRate = 0;
  const pending = [...sources.values()];
  // A dense comp should not spin up dozens of simultaneous native decoders.
  for (let i = 0; i < pending.length; i += 4) {
    await Promise.all(pending.slice(i, i + 4).map(async ({ wav, lead, indices }) => {
      const start = indices[0];
      const length = indices[indices.length - 1] - start + 1;
      const duration = Math.max(0.02, length * width);
      const offset = (region.offsetBeats ?? 0) + lead + first + start * width;
      const detail = await read(wav, offset, duration, Math.max(32, length));
      // A slice outside a short source can make an older desktop host
      // return the entire file. Prefer the local preview to a false match.
      if (!detail?.maxPeaks.length || !detail.sampleRate || !(detail.durationSeconds > 0) ||
          detail.durationSeconds > duration * 60 / bpm + 1 / detail.sampleRate) {
        throw new Error('No matching take waveform');
      }
      sampleRate = detail.sampleRate;
      const seconds = detail.durationSeconds;
      const scale = width * 60 / bpm * detail.maxPeaks.length / seconds;
      for (const target of indices) {
        const n = Math.floor((target - start + 0.5) * scale);
        if (n >= detail.maxPeaks.length) continue;
        minPeaks[target] = detail.minPeaks[n];
        maxPeaks[target] = detail.maxPeaks[n];
        rmsPeaks[target] = detail.rmsPeaks[n];
      }
    }));
  }
  return { minPeaks, maxPeaks, rmsPeaks, sampleRate, durationSeconds: width * count * 60 / bpm };
}
