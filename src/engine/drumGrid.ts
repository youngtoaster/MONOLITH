import type { MidiNote } from '../types/daw';

export const DRUM_GRID_STEPS = 16;
export const DRUM_STEP_BEATS = 0.25;

export const DRUM_GRID_ROWS = [
  { pitch: 36, name: 'Kick' },
  { pitch: 38, name: 'Snare' },
  { pitch: 39, name: 'Clap' },
  { pitch: 42, name: 'Closed hat' },
  { pitch: 46, name: 'Open hat' },
  { pitch: 45, name: 'Tom' },
] as const;

export function stepIndexForNote(note: Pick<MidiNote, 'startBeat'>, stepBeats = DRUM_STEP_BEATS): number {
  return Math.round(note.startBeat / stepBeats);
}

export function noteOnStep(
  notes: MidiNote[] | undefined,
  pitch: number,
  step: number,
  stepBeats = DRUM_STEP_BEATS,
): MidiNote | undefined {
  return (notes ?? []).find(note => note.pitch === pitch && stepIndexForNote(note, stepBeats) === step);
}

export function toggleDrumStep(
  notes: MidiNote[] | undefined,
  pitch: number,
  step: number,
  createId: () => string,
  stepBeats = DRUM_STEP_BEATS,
): MidiNote[] {
  const current = notes ?? [];
  const existing = noteOnStep(current, pitch, step, stepBeats);
  if (existing) return current.filter(note => note.id !== existing.id);
  return [...current, {
    id: createId(),
    pitch,
    velocity: pitch === 36 || pitch === 38 ? 112 : 88,
    startBeat: step * stepBeats,
    durationBeats: pitch === 46 ? stepBeats * 1.5 : stepBeats * 0.8,
  }];
}
