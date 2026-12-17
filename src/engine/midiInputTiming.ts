import type { MidiMonitorEvent } from '../types/daw';

export const MIDI_TICKS = 960;
export const MIDI_INPUT_TIMINGS = {
  played: { label: 'As played', steps: MIDI_TICKS },
  '1/32': { label: '1/32', steps: 8 },
  '1/16T': { label: '1/16 triplet', steps: 6 },
  '1/16': { label: '1/16', steps: 4 },
  '1/8T': { label: '1/8 triplet', steps: 3 },
  '1/8': { label: '1/8', steps: 2 },
  '1/4': { label: '1/4', steps: 1 },
} as const;
export type MidiInputTiming = keyof typeof MIDI_INPUT_TIMINGS;
const preference = 'monolith.midi.inputTiming.v1';

export function loadMidiInputTiming(): MidiInputTiming {
  try {
    const timing = localStorage.getItem(preference);
    if (timing && Object.hasOwn(MIDI_INPUT_TIMINGS, timing)) return timing as MidiInputTiming;
  } catch { /* No storage in tests or a restricted webview. */ }
  return '1/16';
}

export function saveMidiInputTiming(timing: MidiInputTiming) {
  try { localStorage.setItem(preference, timing); } catch { /* Keep the session preference. */ }
}

export const midiSource = (event: MidiMonitorEvent) =>
  JSON.stringify([event.portIndex ?? event.portName, event.channel]);

// Clip and cycle ends are exclusive. If a very short pickup contains no
// complete grid point, keep it inside the audible window, not before the loop.
function snap(beat: number, steps: number, from: number, to: number) {
  const first = Math.ceil(from * steps);
  const last = Math.ceil(to * steps) - 1;
  return last < first ? beat : Math.max(first, Math.min(last, Math.round(beat * steps))) / steps;
}

interface Hit {
  noteId: string;
  grid: number;
  performed: number;
  startBeat: number;
}

interface SourceClock {
  clipId: string;
  observed: number;
  aligned: number;
  time: number;
  bpm: number;
  hits: Map<number, Hit>;
}

// The playhead advances at UI cadence, but packets include a high-resolution
// timestamp relative to their own input. Anchor to the playhead, then measure
// the intervals within each burst on that source's clock. Never extrapolate
// through a seek, loop wrap, tempo change, clock restart or a long UI stall.
export class MidiInputClock {
  private sources = new Map<string, SourceClock>();

  reset() { this.sources.clear(); }

  capture(event: MidiMonitorEvent, clipId: string, noteId: string, observed: number,
    from: number, to: number, bpm: number, timing: MidiInputTiming) {
    const source = midiSource(event);
    const prior = this.sources.get(source);
    const time = event.timestampMs;
    let aligned = observed;
    let hits = new Map<number, Hit>();
    if (prior && prior.clipId === clipId && prior.bpm === bpm &&
        observed >= prior.observed && time >= prior.time && time - prior.time <= 1000) {
      const expected = prior.aligned + (time - prior.time) * bpm / 60_000;
      if (expected >= from && expected < to && Math.abs(expected - observed) <= bpm * 0.1 / 60) {
        aligned = expected;
        hits = prior.hits;
      }
    }
    this.sources.set(source, { clipId, observed, aligned, time, bpm, hits });
    const performed = snap(aligned, MIDI_TICKS, from, to);
    const grid = snap(aligned, MIDI_INPUT_TIMINGS[timing].steps, from, to);
    const previous = event.note === undefined ? undefined : hits.get(event.note);
    // Two attacks on the same pitch and grid point would become one at
    // playback. Restore the performed pair instead of discarding a drum roll.
    const collision = previous && previous.grid === grid && performed > previous.performed ? previous : undefined;
    const startBeat = collision ? performed : grid;
    if (event.note !== undefined) hits.set(event.note, { noteId, performed, grid, startBeat });
    return { startBeat, aligned, collision };
  }
}
