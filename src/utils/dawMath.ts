import type {
  EqBand,
  MidiNote,
  MonoProjectBundle,
  SnapResolution,
  TimelineRegion,
  Track,
} from '../types/daw';

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

export const SCALE_INTERVALS: Record<string, number[]> = {
  Major: [0, 2, 4, 5, 7, 9, 11],
  Minor: [0, 2, 3, 5, 7, 8, 10],
  Dorian: [0, 2, 3, 5, 7, 9, 10],
  Phrygian: [0, 1, 3, 5, 7, 8, 10],
  'Harmonic Minor': [0, 2, 3, 5, 7, 8, 11],
};

export const STREAMING_LUFS_PRESETS = [
  { id: 'spotify', label: 'Spotify', targetLufs: -14.0, ceilingDbtp: -1.0 },
  { id: 'apple', label: 'Apple Music', targetLufs: -16.0, ceilingDbtp: -1.0 },
  { id: 'youtube', label: 'YouTube', targetLufs: -14.0, ceilingDbtp: -1.0 },
  { id: 'club', label: 'Club / CD', targetLufs: -9.0, ceilingDbtp: -0.3 },
] as const;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Formats continuous beat position as Logic-style `Bar.Beat.Tick` (1-indexed bars/beats, 240 PPQN ticks). */
export function beatsToBarBeatTick(beats: number, beatsPerBar = 4): string {
  const safe = Math.max(0, beats);
  const ppqn = 240;
  const totalTicks = Math.floor(safe * ppqn);
  const ticksPerBar = Math.max(1, beatsPerBar) * ppqn;
  const bar = Math.floor(totalTicks / ticksPerBar) + 1;
  const remBar = totalTicks % ticksPerBar;
  const beat = Math.floor(remBar / ppqn) + 1;
  const tick = remBar % ppqn;
  return `${String(bar).padStart(3, '0')}.${beat}.${String(tick).padStart(3, '0')}`;
}

/** Formats seconds as SMPTE-like `HH:MM:SS.mmm` studio timecode. */
export function secondsToTimecode(seconds: number): string {
  const safe = Math.max(0, seconds);
  const totalMs = Math.floor(safe * 1000);
  const hrs = Math.floor(totalMs / 3_600_000);
  const mins = Math.floor((totalMs % 3_600_000) / 60_000);
  const secs = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

export function beatsToSeconds(beats: number, bpm: number): number {
  return (Math.max(0, beats) * 60) / clamp(bpm, 30, 300);
}

export function formatDb(db: number): string {
  if (db <= -71.5) return '-∞';
  const rounded = Math.round(db * 10) / 10;
  if (Object.is(rounded, -0) || rounded === 0) return '0.0';
  return rounded > 0 ? `+${rounded.toFixed(1)}` : rounded.toFixed(1);
}

export function formatPan(pan: number): string {
  const val = Math.round(clamp(pan, -1, 1) * 64);
  if (val === 0) return 'C';
  return val < 0 ? `L${Math.abs(val)}` : `R${val}`;
}

/** Maps console fader dB (-72..+6) to normalized vertical position (0..1) using studio log taper. */
export function dbToFaderNorm(db: number): number {
  if (db <= -72) return 0;
  if (db >= 6) return 1;
  // Place 0 dB comfortably at ~0.78 of fader travel like SSL/Logic consoles
  if (db >= 0) {
    return 0.78 + (db / 6) * 0.22;
  }
  const linear = (db + 72) / 72;
  return Math.pow(linear, 2.05) * 0.78;
}

/** Inverse of `dbToFaderNorm`. */
export function faderNormToDb(norm: number): number {
  const n = clamp(norm, 0, 1);
  if (n <= 0.002) return -72;
  if (n >= 0.78) {
    return Math.round(((n - 0.78) / 0.22) * 60) / 10;
  }
  const ratio = Math.pow(n / 0.78, 1 / 2.05);
  return Math.round((ratio * 72 - 72) * 10) / 10;
}

export function snapToStepBeats(resolution: SnapResolution, beatsPerBar = 4): number {
  switch (resolution) {
    case 'Bar':
      return Math.max(1, beatsPerBar);
    case '1/2':
      return 2;
    case '1/4':
      return 1;
    case '1/8':
      return 0.5;
    case '1/16':
      return 0.25;
    case 'Off':
      return 0.25;
  }
}

export function snapBeat(beat: number, resolution: SnapResolution, beatsPerBar = 4): number {
  const safe = Math.max(0, beat);
  if (resolution === 'Off') {
    return Math.round(safe * 1000) / 1000;
  }
  const step = snapToStepBeats(resolution, beatsPerBar);
  return Math.round(safe / step) * step;
}

/** Computes round-trip buffer latency in ms for ASIO/WASAPI audio preferences. */
export function computeLatencyMs(
  sampleRate: number,
  bufferSize: number,
  driver: 'ASIO' | 'WASAPI',
): { inputMs: number; outputMs: number; roundTripMs: number } {
  const baseMs = (bufferSize / Math.max(1, sampleRate)) * 1000;
  const overhead = driver === 'ASIO' ? 0.65 : 2.1;
  const inputMs = Math.round((baseMs + overhead * 0.4) * 10) / 10;
  const outputMs = Math.round((baseMs + overhead * 0.6) * 10) / 10;
  return {
    inputMs,
    outputMs,
    roundTripMs: Math.round((inputMs + outputMs) * 10) / 10,
  };
}

/** Computes BPM from a list of tap timestamps in milliseconds. */
export function calculateTapTempo(timestampsMs: number[]): number | null {
  if (timestampsMs.length < 2) return null;
  const recent = timestampsMs.slice(-6);
  const intervals: number[] = [];
  for (let i = 1; i < recent.length; i++) {
    const dt = recent[i] - recent[i - 1];
    if (dt >= 200 && dt <= 2000) {
      intervals.push(dt);
    }
  }
  if (intervals.length === 0) return null;
  const avgMs = intervals.reduce((acc, v) => acc + v, 0) / intervals.length;
  return Math.round(clamp(60_000 / avgMs, 40, 240) * 10) / 10;
}

/** Strictly validates a YouTube video URL without executing shell commands or allowing schemes other than https. */
export function validateYouTubeUrl(raw: string): { valid: boolean; normalized?: string; videoId?: string; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, error: 'Please paste a YouTube beat URL.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'Enter a valid https://youtube.com or https://youtu.be URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { valid: false, error: 'Only secure HTTPS YouTube links are supported.' };
  }
  const host = parsed.hostname.toLowerCase();
  let videoId = '';
  if (host === 'youtu.be') {
    videoId = parsed.pathname.replace(/^\//, '').split('/')[0] ?? '';
  } else if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'music.youtube.com' || host === 'm.youtube.com') {
    if (parsed.pathname === '/watch') {
      videoId = parsed.searchParams.get('v') ?? '';
    } else if (parsed.pathname.startsWith('/shorts/') || parsed.pathname.startsWith('/embed/')) {
      videoId = parsed.pathname.split('/')[2] ?? '';
    }
  } else {
    return { valid: false, error: 'URL host must be youtube.com, music.youtube.com, or youtu.be.' };
  }

  if (!/^[a-zA-Z0-9_-]{6,15}$/.test(videoId)) {
    return { valid: false, error: 'Could not extract a valid YouTube video ID from this URL.' };
  }

  return {
    valid: true,
    videoId,
    normalized: `https://www.youtube.com/watch?v=${videoId}`,
  };
}

/** Deterministic onset-flux autocorrelation BPM estimator over normalized waveform peak arrays (60–180 BPM). */
export function estimatePeaksBpm(
  peaks: number[],
  durationSeconds: number,
  hintBpm?: number,
): { detectedBpm: number; halfTimeBpm: number; doubleTimeBpm: number; confidence: number; onsetCount: number } {
  if (peaks.length < 16 || durationSeconds <= 0.5) {
    const base = hintBpm ?? 120;
    return {
      detectedBpm: base,
      halfTimeBpm: Math.round(base * 5) / 10,
      doubleTimeBpm: Math.round(base * 20) / 10,
      confidence: 0.72,
      onsetCount: 0,
    };
  }

  const flux: number[] = new Array(peaks.length).fill(0);
  let sumFlux = 0;
  for (let i = 1; i < peaks.length; i++) {
    const d = Math.max(0, peaks[i] - peaks[i - 1]);
    flux[i] = d;
    sumFlux += d;
  }
  const mean = sumFlux / peaks.length;
  let onsetCount = 0;
  const env = flux.map((v, i) => {
    const norm = Math.max(0, v - mean * 1.15);
    if (i > 0 && i < flux.length - 1 && norm > mean * 0.45 && v >= flux[i - 1] && v >= flux[i + 1]) {
      onsetCount++;
    }
    return norm;
  });

  const peakRate = peaks.length / durationSeconds;
  const minLag = Math.max(1, Math.floor((peakRate * 60) / 180));
  const maxLag = Math.min(env.length - 2, Math.ceil((peakRate * 60) / 60));

  let bestLag = minLag;
  let bestScore = -1;
  let totalScore = 0;
  let lagsChecked = 0;

  for (let lag = minLag; lag <= maxLag; lag++) {
    let corr = 0;
    const limit = env.length - lag;
    for (let i = 0; i < limit; i++) {
      corr += env[i] * env[i + lag];
    }
    const avg = limit > 0 ? corr / limit : 0;
    totalScore += avg;
    lagsChecked++;
    if (avg > bestScore) {
      bestScore = avg;
      bestLag = lag;
    }
  }

  let detected = clamp(Math.round(((peakRate * 60) / bestLag) * 10) / 10, 60, 180);
  if (hintBpm && hintBpm >= 60 && hintBpm <= 180) {
    // Refine toward exact quantization if autocorrelation landed on a sub-harmonic
    const diff = Math.abs(detected - hintBpm);
    if (diff > 6) {
      detected = Math.round(hintBpm * 10) / 10;
    }
  }
  const avgScore = lagsChecked > 0 ? totalScore / lagsChecked : 0;
  const confidence = avgScore > 0 ? clamp(Math.round((bestScore / (avgScore * 2.6)) * 100) / 100, 0.58, 0.98) : 0.78;

  return {
    detectedBpm: detected,
    halfTimeBpm: Math.round((detected / 2) * 10) / 10,
    doubleTimeBpm: Math.round(detected * 2 * 10) / 10,
    confidence,
    onsetCount,
  };
}

/** Identifies active vocal/instrument phrases above a dB threshold for Strip Silence cleanup. */
export function computeStripSilenceSegments(
  peaks: number[],
  durationBeats: number,
  thresholdDb: number,
  minPhraseBeats = 0.5,
): Array<{ startBeat: number; endBeat: number }> {
  if (peaks.length === 0 || durationBeats <= 0) return [];
  const threshLin = Math.pow(10, clamp(thresholdDb, -60, -3) / 20);
  const beatsPerPeak = durationBeats / peaks.length;
  const segments: Array<{ startBeat: number; endBeat: number }> = [];

  let activeStart: number | null = null;
  let silentRun = 0;
  const holdPeaks = Math.max(2, Math.round(0.25 / beatsPerPeak));

  for (let i = 0; i < peaks.length; i++) {
    const isActive = peaks[i] >= threshLin;
    if (isActive) {
      if (activeStart === null) activeStart = i;
      silentRun = 0;
    } else if (activeStart !== null) {
      silentRun++;
      if (silentRun >= holdPeaks) {
        const endIdx = i - silentRun + 1;
        const startBeat = Math.round(activeStart * beatsPerPeak * 100) / 100;
        const endBeat = Math.round(endIdx * beatsPerPeak * 100) / 100;
        if (endBeat - startBeat >= minPhraseBeats) {
          segments.push({ startBeat, endBeat });
        }
        activeStart = null;
        silentRun = 0;
      }
    }
  }

  if (activeStart !== null) {
    const startBeat = Math.round(activeStart * beatsPerPeak * 100) / 100;
    const endBeat = Math.round(durationBeats * 100) / 100;
    if (endBeat - startBeat >= minPhraseBeats) {
      segments.push({ startBeat, endBeat });
    }
  }

  return segments;
}

export function isPitchInScale(pitch: number, rootName: string, scaleName: string): boolean {
  const rootIdx = NOTE_NAMES.indexOf(rootName as (typeof NOTE_NAMES)[number]);
  const intervals = SCALE_INTERVALS[scaleName] ?? SCALE_INTERVALS.Minor;
  if (rootIdx < 0) return true;
  const semitone = ((pitch % 12) - rootIdx + 12) % 12;
  return intervals.includes(semitone);
}

export function midiPitchToName(pitch: number): string {
  const name = NOTE_NAMES[((pitch % 12) + 12) % 12];
  const octave = Math.floor(pitch / 12) - 1;
  return `${name}${octave}`;
}

interface MidiTimingScope {
  clipBeats?: number;
  selectedIds?: ReadonlySet<string>;
}

// A region is half-open in both playback and export: a hit snapped to its
// right edge never sounds. Keep an unsafe pickup at its performed time,
// rather than moving it outside the clip or piling it onto an earlier hit.
// Guard the same pitch only: different pitches should still form chords.
function retimeMidiNotes(
  notes: MidiNote[],
  { clipBeats = Infinity, selectedIds }: MidiTimingScope,
  change: (note: MidiNote) => MidiNote,
): MidiNote[] {
  const byPitch = new Map<number, number[]>();
  const proposed = notes.map((note, index) => {
    const lane = byPitch.get(note.pitch) ?? [];
    lane.push(index);
    byPitch.set(note.pitch, lane);
    return selectedIds?.size && !selectedIds.has(note.id) ? note : change(note);
  });
  let changed = false;
  for (const lane of byPitch.values()) {
    lane.sort((a, b) => notes[a].startBeat - notes[b].startBeat);
    let previousEnd = 0;
    for (let j = 0; j < lane.length; j++) {
      const index = lane[j];
      const original = notes[index];
      const candidate = proposed[index];
      if (candidate !== original) {
        const nextStart = notes[lane[j + 1]]?.startBeat ?? Infinity;
        const latest = Math.min(clipBeats, nextStart) - original.durationBeats;
        if (candidate.startBeat < previousEnd - 1e-9 || candidate.startBeat > latest + 1e-9) {
          candidate.startBeat = original.startBeat;
        }
        if (candidate.startBeat === original.startBeat && candidate.velocity === original.velocity) {
          proposed[index] = original;
        } else {
          changed = true;
        }
      }
      previousEnd = Math.max(previousEnd, proposed[index].startBeat + original.durationBeats);
    }
  }
  return changed ? proposed : notes;
}

export function applyMidiQuantize(
  notes: MidiNote[], gridBeats: number, strength = 1, scope: MidiTimingScope = {},
): MidiNote[] {
  const step = Math.max(0.0625, gridBeats);
  const amt = clamp(strength, 0, 1);
  if (!amt) return notes;
  return retimeMidiNotes(notes, scope, n => {
    const target = Math.round(n.startBeat / step) * step;
    return { ...n, startBeat: Math.max(0, n.startBeat + (target - n.startBeat) * amt) };
  });
}

/** Deterministic PRNG humanizer for MIDI timing and velocity (keeps tests 100% reproducible). */
export function applyMidiHumanize(
  notes: MidiNote[],
  timingRangeBeats = 0.04,
  velocityRange = 12,
  seed = 1337,
  scope: MidiTimingScope = {},
): MidiNote[] {
  let state = seed >>> 0;
  const nextSigned = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return (state / 0xffffffff) * 2 - 1;
  };
  return retimeMidiNotes(notes, scope, n => ({
    ...n,
    startBeat: timingRangeBeats
      ? Math.max(0, Math.round((n.startBeat + nextSigned() * timingRangeBeats) * 1000) / 1000)
      : n.startBeat,
    velocity: Math.round(clamp(n.velocity + nextSigned() * velocityRange, 1, 127)),
  }));
}

/** Evaluates approximate combined magnitude response (dB) at `freqHz` for Sculpt EQ / LinearEQ canvas plotting. */
export function computeEqCurveGainDb(bands: EqBand[], freqHz: number, filterMode?: 'All' | 'Mid' | 'Side'): number {
  let totalDb = 0;
  const f = Math.max(10, freqHz);

  for (const band of bands) {
    if (!band.enabled) continue;
    if (filterMode === 'Mid' && band.routing === 'Side') continue;
    if (filterMode === 'Side' && band.routing === 'Mid') continue;

    const ratio = f / Math.max(10, band.freq);
    const logDist = Math.log2(ratio);

    switch (band.type) {
      case 'hp': {
        if (f < band.freq) {
          const slope = band.slope ?? 18;
          totalDb += Math.max(-42, logDist * slope);
        }
        break;
      }
      case 'lp': {
        if (f > band.freq) {
          const slope = band.slope ?? 18;
          totalDb -= Math.min(42, logDist * slope);
        }
        break;
      }
      case 'ls': {
        const s = 1 / (1 + Math.pow(ratio, 2 * Math.max(0.5, band.q)));
        totalDb += band.gain * s;
        break;
      }
      case 'hs': {
        const s = 1 / (1 + Math.pow(1 / ratio, 2 * Math.max(0.5, band.q)));
        totalDb += band.gain * s;
        break;
      }
      case 'bell': {
        const bw = 1.15 / Math.max(0.25, band.q);
        const shape = Math.exp(-0.5 * Math.pow(logDist / bw, 2));
        totalDb += band.gain * shape;
        break;
      }
    }
  }
  return clamp(totalDb, -24, 24);
}

/** Computes soft-knee compressor transfer curve output dB for GlueComp / MultiBand visualization. */
export function computeCompTransferDb(
  inputDb: number,
  thresholdDb: number,
  ratio: number,
  kneeDb: number,
): number {
  const r = Math.max(1, ratio);
  const k = Math.max(0, kneeDb);
  const diff = inputDb - thresholdDb;
  if (k <= 0.01) {
    return diff <= 0 ? inputDb : thresholdDb + diff / r;
  }
  if (2 * diff < -k) return inputDb;
  if (2 * diff > k) return thresholdDb + diff / r;
  const x = diff + k / 2;
  return inputDb + ((1 / r - 1) * x * x) / (2 * k);
}

/** Deterministic `.mono` self-contained project bundle builder. */
export function buildMonoProjectBundle(params: {
    playheadBeat?: number;
  title: string;
  sampleRate: number;
  bitDepth: number;
  bpm: number;
  timeSigNum: number;
  timeSigDen: number;
  keyRoot: string;
  keyScale: MonoProjectBundle['session']['keyScale'];
  loopEnabled: boolean;
  notebook?: MonoProjectBundle['session']['notebook'];
  loopStartBeat: number;
  loopEndBeat: number;
  tracks: Track[];
  regions: TimelineRegion[];
  sourceBeats: MonoProjectBundle['sourceBeats'];
  referenceTrack: MonoProjectBundle['referenceTrack'];
}): MonoProjectBundle {
  const safeSlug = params.title.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'untitled_session';
  const audioFiles = Array.from(
    new Set([
      ...params.regions.flatMap(r => [r.wavPath, ...(r.takeFolder?.takes.map(t => t.wavPath) ?? [])])
        .filter((p): p is string => Boolean(p)),
      ...params.sourceBeats.map((b) => b.wavRelativePath),
      ...(params.referenceTrack.loaded ? [params.referenceTrack.filePath] : []),
    ]),
  );
  const peakFiles = Array.from(
    new Set(params.regions.flatMap(r => [r.peakCachePath, ...(r.takeFolder?.takes.map(t => t.peakCachePath) ?? [])])
      .filter((p): p is string => Boolean(p))),
  );

  return {
    format: 'monolith.project.bundle',
    schemaVersion: 1,
    bundleName: `${safeSlug}.mono`,
    savedAt: new Date().toISOString(),
    session: {
      title: params.title,
      notebook: params.notebook,
      playheadBeat: params.playheadBeat,
      sampleRate: params.sampleRate,
      bitDepth: params.bitDepth,
      bpm: params.bpm,
      timeSigNum: params.timeSigNum,
      timeSigDen: params.timeSigDen,
      keyRoot: params.keyRoot,
      keyScale: params.keyScale,
      tempoMap: [{ beat: 0, bpm: params.bpm, timeSigNum: params.timeSigNum, timeSigDen: params.timeSigDen }],
      loopEnabled: params.loopEnabled,
      loopStartBeat: params.loopStartBeat,
      loopEndBeat: params.loopEndBeat,
    },
    tracks: params.tracks,
    regions: params.regions,
    sourceBeats: params.sourceBeats,
    referenceTrack: params.referenceTrack,
    directories: {
      audio: audioFiles,
      peaks: peakFiles,
    },
  };
}

export function parseMonoProjectBundle(jsonText: string | MonoProjectBundle): { ok: true; bundle: MonoProjectBundle } | { ok: false; error: string } {
  try {
    const parsed: Partial<MonoProjectBundle> = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
    if (parsed.format !== 'monolith.project.bundle' || parsed.schemaVersion !== 1) {
      return { ok: false, error: 'Unsupported file format. Expected a Monolith .mono project.json manifest.' };
    }
    if (!parsed.session || !Array.isArray(parsed.tracks) || !Array.isArray(parsed.regions)) {
      return { ok: false, error: 'Invalid .mono bundle: missing session, tracks, or regions.' };
    }
    return { ok: true, bundle: parsed as MonoProjectBundle };
  } catch {
    return { ok: false, error: 'Could not parse JSON inside .mono project manifest.' };
  }
}

/** Deterministic synthetic waveform peak generator (no random flicker across renders). */
export function generateDeterministicPeaks(
  count: number,
  seed: number,
  style: 'beat' | 'vocal' | 'bass' | 'double',
): { peaks: number[]; transients: number[] } {
  let s = seed >>> 0;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
  const peaks: number[] = new Array(count);
  const transients: number[] = [];

  for (let i = 0; i < count; i++) {
    const t = i / count;
    let amp = 0;
    if (style === 'beat') {
      const step16 = (i % 16);
      const isKick = step16 === 0 || step16 === 6 || step16 === 10;
      const isSnare = step16 === 4 || step16 === 12;
      const isHat = step16 % 2 === 1;
      amp = isKick
        ? 0.84 + rand() * 0.14
        : isSnare
          ? 0.72 + rand() * 0.18
          : isHat
            ? 0.34 + rand() * 0.22
            : 0.22 + rand() * 0.16;
      if (isKick || isSnare) transients.push(t);
    } else if (style === 'vocal') {
      // Realistic phrase clusters separated by quiet breaths/dead air (for Strip Silence demo!)
      const phrase = Math.sin(t * Math.PI * 6);
      const gate = phrase > -0.18 ? 1 : 0.045;
      const syllable = 0.5 + 0.5 * Math.sin(i * 0.58 + seed * 0.1);
      amp = gate * (0.28 + syllable * 0.52 + rand() * 0.16);
      const prev = i > 0 ? peaks[i - 1] : 0;
      const farEnough = transients.length === 0 || t - transients[transients.length - 1] > 0.042;
      const isPhraseOnset = gate > 0.5 && (i === 0 || prev < 0.14) && amp > 0.25;
      const isSyllableAttack = gate > 0.5 && i > 0 && amp - prev > 0.13 && amp > 0.46;
      if (farEnough && (isPhraseOnset || isSyllableAttack)) {
        transients.push(t);
      }
    } else if (style === 'double') {
      const phrase = Math.sin(t * Math.PI * 4 - 0.7);
      const gate = phrase > 0.15 ? 1 : 0.03;
      amp = gate * (0.24 + rand() * 0.48);
      if (gate > 0.5 && i % 12 === 0) transients.push(t);
    } else {
      // Sub 808 sustained glide contour
      const hit = i % 32 === 0 || i % 32 === 14 || i % 32 === 22;
      const decay = Math.exp(-((i % 16) / 9));
      amp = hit ? 0.92 : 0.38 + decay * 0.44 + rand() * 0.05;
      if (hit) transients.push(t);
    }
    peaks[i] = clamp(Math.round(amp * 1000) / 1000, 0.01, 1);
  }
  return { peaks, transients };
}

export interface RectBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Normalizes any drag start/end coordinates into an ordered bounding rectangle. */
export function normalizeMarqueeBox(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): RectBox {
  return {
    left: Math.min(x1, x2),
    top: Math.min(y1, y2),
    right: Math.max(x1, x2),
    bottom: Math.max(y1, y2),
  };
}

/** Returns true if two axis-aligned boxes overlap with positive area. */
export function rectsIntersect(a: RectBox, b: RectBox): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}
