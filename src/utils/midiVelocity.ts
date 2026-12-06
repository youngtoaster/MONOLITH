import type { MidiNote } from '../types/daw';
import { clamp } from './dawMath';

export type VelocityCurveShape = 'linear' | 'exp' | 'log';

export interface VelocityStrokePoint {
  beat: number;
  velocity: number; // 1..127
}

export interface ParsedMidiEvent {
  kind: 'note_on' | 'note_off' | 'control_change' | 'pitch_bend' | 'channel_pressure';
  channel: number; // 1..16
  note?: number;
  velocity?: number;
  controller?: number;
  value?: number;
}

/**
 * Applies a velocity ramp curve (`linear`, `exp`, or `log`) across notes whose
 * `startBeat` lies between `startBeat` and `endBeat`. If `selectedIds` is provided
 * and non-empty, only selected notes within the span are modified.
 */
export function applyVelocityRamp(
  notes: MidiNote[],
  startBeat: number,
  startVel: number,
  endBeat: number,
  endVel: number,
  shape: VelocityCurveShape = 'linear',
  selectedIds?: Set<string>,
): MidiNote[] {
  const reversed = endBeat < startBeat;
  const loBeat = reversed ? endBeat : startBeat;
  const hiBeat = reversed ? startBeat : endBeat;
  const v0 = clamp(reversed ? endVel : startVel, 1, 127);
  const v1 = clamp(reversed ? startVel : endVel, 1, 127);
  const span = hiBeat - loBeat;
  const filterBySelection = Boolean(selectedIds && selectedIds.size > 0);

  return notes.map((note) => {
    if (filterBySelection && !selectedIds!.has(note.id)) return note;
    if (note.startBeat < loBeat - 0.001 || note.startBeat > hiBeat + 0.001) return note;

    const rawT = span <= 0.0001 ? 1 : clamp((note.startBeat - loBeat) / span, 0, 1);
    let curvedT = rawT;
    if (shape === 'exp') {
      curvedT = rawT * rawT;
    } else if (shape === 'log') {
      curvedT = Math.sqrt(rawT);
    }

    const velocity = Math.round(clamp(v0 + (v1 - v0) * curvedT, 1, 127));
    return { ...note, velocity };
  });
}

/**
 * Applies a freehand drawn velocity curve (pencil stroke) to any note whose
 * `startBeat` falls within the stroke's horizontal beat span (plus `toleranceBeats`),
 * using piecewise-linear interpolation between sorted pointer stroke samples.
 */
export function applyVelocityStroke(
  notes: MidiNote[],
  rawPoints: VelocityStrokePoint[],
  toleranceBeats = 0.2,
  selectedIds?: Set<string>,
): MidiNote[] {
  if (rawPoints.length === 0) return notes;
  const sorted = [...rawPoints].sort((a, b) => a.beat - b.beat);
  const minBeat = sorted[0].beat - toleranceBeats;
  const maxBeat = sorted[sorted.length - 1].beat + toleranceBeats;
  const filterBySelection = Boolean(selectedIds && selectedIds.size > 0);

  const sampleAt = (beat: number): number => {
    if (beat <= sorted[0].beat) return sorted[0].velocity;
    if (beat >= sorted[sorted.length - 1].beat) return sorted[sorted.length - 1].velocity;
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i];
      const b = sorted[i + 1];
      if (beat >= a.beat && beat <= b.beat) {
        const dt = b.beat - a.beat;
        if (dt <= 0.0001) return b.velocity;
        const frac = (beat - a.beat) / dt;
        return a.velocity + (b.velocity - a.velocity) * frac;
      }
    }
    return sorted[sorted.length - 1].velocity;
  };

  return notes.map((note) => {
    if (filterBySelection && !selectedIds!.has(note.id)) return note;
    if (note.startBeat < minBeat || note.startBeat > maxBeat) return note;
    const velocity = Math.round(clamp(sampleAt(note.startBeat), 1, 127));
    return { ...note, velocity };
  });
}

/**
 * Applies expressive one-click velocity shapers across all (or selected) notes:
 * - `crescendo`: smooth 44 -> 118 swell across region notes
 * - `decrescendo`: smooth 118 -> 44 fade out
 * - `accent`: boosts downbeats (beats 0, 2, 4...) and softens off-beat ghost notes
 * - `compress`: tightens dynamic range by 50% toward target velocity 92
 */
export function applyVelocityPreset(
  notes: MidiNote[],
  preset: 'crescendo' | 'decrescendo' | 'accent' | 'compress',
  selectedIds?: Set<string>,
): MidiNote[] {
  if (notes.length === 0) return notes;
  const filterBySelection = Boolean(selectedIds && selectedIds.size > 0);
  const targets = filterBySelection ? notes.filter((n) => selectedIds!.has(n.id)) : notes;
  if (targets.length === 0) return notes;

  const minBeat = Math.min(...targets.map((n) => n.startBeat));
  const maxBeat = Math.max(...targets.map((n) => n.startBeat));

  if (preset === 'crescendo') {
    return applyVelocityRamp(notes, minBeat, 44, maxBeat, 118, 'exp', selectedIds);
  }
  if (preset === 'decrescendo') {
    return applyVelocityRamp(notes, minBeat, 118, maxBeat, 44, 'log', selectedIds);
  }

  return notes.map((note) => {
    if (filterBySelection && !selectedIds!.has(note.id)) return note;
    if (preset === 'accent') {
      const beatInBar = ((note.startBeat % 4) + 4) % 4;
      const isStrongBeat = Math.abs(beatInBar) < 0.06 || Math.abs(beatInBar - 2) < 0.06;
      const isQuarter = Math.abs(beatInBar - Math.round(beatInBar)) < 0.06;
      const velocity = isStrongBeat ? 116 : isQuarter ? 92 : 66;
      return { ...note, velocity };
    }
    // Compress dynamic range by 50% toward 92
    const compressed = Math.round(clamp(92 + (note.velocity - 92) * 0.5, 1, 127));
    return { ...note, velocity: compressed };
  });
}

/** Maps MIDI velocity (1..127) to Monolith's matte-black hardware palette (cool cyan -> bright amber). */
export function velocityToHardwareColor(velocity: number): string {
  const v = clamp(velocity, 1, 127);
  if (v >= 106) return '#F59E0B'; // Fortissimo accent (Amber)
  if (v >= 80) return '#22D3EE';  // Strong/Mezzo-forte (Bright Cyan)
  if (v >= 52) return '#06B6D4';  // Mezzo-piano (Core Cyan)
  return '#0E7490';               // Ghost / Soft note (Deep Teal)
}

/** Parses standard MIDI 1.0 channel voice bytes (mirrors `src-tauri/src/midi/events.rs`). */
export function parseMidiBytes(bytes: readonly number[]): ParsedMidiEvent | null {
  if (bytes.length < 2) return null;
  const status = bytes[0];
  if (status < 0x80 || status >= 0xf0) return null;
  const type = status & 0xf0;
  const channel = (status & 0x0f) + 1;

  if (type === 0x80 && bytes.length >= 3) {
    return { kind: 'note_off', channel, note: bytes[1] & 0x7f, velocity: bytes[2] & 0x7f };
  }
  if (type === 0x90 && bytes.length >= 3) {
    const note = bytes[1] & 0x7f;
    const velocity = bytes[2] & 0x7f;
    if (velocity === 0) {
      return { kind: 'note_off', channel, note, velocity: 0 };
    }
    return { kind: 'note_on', channel, note, velocity };
  }
  if (type === 0xb0 && bytes.length >= 3) {
    return { kind: 'control_change', channel, controller: bytes[1] & 0x7f, value: bytes[2] & 0x7f };
  }
  if (type === 0xd0) {
    return { kind: 'channel_pressure', channel, value: bytes[1] & 0x7f };
  }
  if (type === 0xe0 && bytes.length >= 3) {
    const lsb = bytes[1] & 0x7f;
    const msb = bytes[2] & 0x7f;
    return { kind: 'pitch_bend', channel, value: ((msb << 7) | lsb) - 8192 };
  }
  return null;
}
