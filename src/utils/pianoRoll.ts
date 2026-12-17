import type { MidiNote } from '../types/daw';
import { clamp } from './dawMath';

export const MIN_PITCH = 0;
export const MAX_PITCH = 127;
export const PITCH_ROWS = Array.from({ length: MAX_PITCH + 1 }, (_, i) => MAX_PITCH - i);

// Frame the actual performance, not an arbitrary fixed slice of the keyboard.
// For larger arrangements keep the densest playable group in view instead of
// centering the gap between two very distant pitches.
export function pianoFrame(notes: MidiNote[], viewport: number, rowOverride: number | null = null) {
  const counts = new Uint32Array(PITCH_ROWS.length);
  let low = MAX_PITCH;
  let high = MIN_PITCH;
  const firstAtPitch = new Float64Array(PITCH_ROWS.length).fill(Infinity);
  for (const note of notes) {
    const pitch = clamp(Math.round(note.pitch), MIN_PITCH, MAX_PITCH);
    counts[pitch]++;
    low = Math.min(low, pitch);
    high = Math.max(high, pitch);
    firstAtPitch[pitch] = Math.min(firstAtPitch[pitch], note.startBeat);
  }
  const rowHeight = rowOverride ?? (notes.length ? clamp(Math.floor(viewport / (high - low + 3)), 7, 22) : 12);
  const rows = Math.max(1, Math.floor(viewport / rowHeight));
  let center = notes.length ? (low + high) / 2 : 60;
  if (high - low + 1 > rows) {
    let count = 0;
    let best = 0;
    for (let pitch = 0; pitch <= MAX_PITCH; pitch++) {
      count += counts[pitch];
      if (pitch >= rows) count -= counts[pitch - rows];
      if (pitch >= rows - 1 && count > best) {
        best = count;
        center = pitch - (rows - 1) / 2;
      }
    }
  }
  const scrollTop = clamp(Math.round((MAX_PITCH - center + 0.5) * rowHeight - viewport / 2),
    0, Math.max(0, PITCH_ROWS.length * rowHeight - viewport));
  // In a long clip the first note globally might be far outside the fitted
  // vertical range. Start where the visible group actually has a note.
  let firstBeat = Infinity;
  for (let pitch = 0; pitch <= MAX_PITCH; pitch++) {
    const y = (MAX_PITCH - pitch) * rowHeight - scrollTop;
    if (y < viewport && y + rowHeight > 0) firstBeat = Math.min(firstBeat, firstAtPitch[pitch]);
  }
  return { rowHeight, scrollTop, focusPitch: Math.round(center), firstBeat: Number.isFinite(firstBeat) ? firstBeat : 0 };
}

// Clamp the entire gesture once so edge notes never collapse a chord or
// flatten the timing of a multi-note selection.
export function noteMovement(notes: MidiNote[], beats: number, semitones: number, clipBeats: number) {
  let left = clipBeats, right = clipBeats, down = MAX_PITCH, up = MAX_PITCH;
  for (const note of notes) {
    left = Math.min(left, note.startBeat);
    right = Math.min(right, clipBeats - note.startBeat - note.durationBeats);
    down = Math.min(down, note.pitch - MIN_PITCH);
    up = Math.min(up, MAX_PITCH - note.pitch);
  }
  return {
    beats: clamp(beats, -Math.max(0, left), Math.max(0, right)) || 0,
    semitones: clamp(semitones, -Math.max(0, down), Math.max(0, up)) || 0,
  };
}
