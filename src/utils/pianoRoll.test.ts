import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialRegions } from '../data/defaultSession';
import type { MidiNote } from '../types/daw';
import { MAX_PITCH, noteMovement, pianoFrame, PITCH_ROWS } from './pianoRoll';

const make = (pitch: number, startBeat = 0, durationBeats = 1): MidiNote =>
  ({ id: String(pitch), pitch, startBeat, durationBeats, velocity: 100 });

test('all 128 keys are reachable and factory drums, bass and chords open on the notes', () => {
  assert.deepEqual(PITCH_ROWS, Array.from({ length: 128 }, (_, i) => 127 - i));
  for (const clip of createInitialRegions()) {
    const notes = clip.midiNotes!;
    const { rowHeight, scrollTop } = pianoFrame(notes, 173);
    for (const note of notes) {
      const y = (MAX_PITCH - note.pitch) * rowHeight - scrollTop;
      assert.ok(y >= 0 && y + rowHeight <= 173, `${clip.name} ${note.pitch}`);
    }
  }
});

test('a wide range never opens on empty space and an empty clip centers on middle C', () => {
  const { rowHeight, scrollTop } = pianoFrame([make(127), make(0), make(1), make(2)], 90);
  for (const pitch of [0, 1, 2]) {
    const y = (MAX_PITCH - pitch) * rowHeight - scrollTop;
    assert.ok(y >= 0 && y + rowHeight <= 90);
  }
  assert.equal(pianoFrame([make(127), make(33, 128), make(34, 129)], 90).firstBeat, 128);
  assert.equal(pianoFrame([], 140).focusPitch, 60);
  assert.equal(pianoFrame([make(127)], 140).scrollTop, 0);
  assert.equal(pianoFrame([make(35, 8), make(53, 4)], 140).firstBeat, 4);
});

test('dragging and transposing keep chord spacing and note ends inside the clip', () => {
  const chord = [make(1, 0.5), make(120, 5, 2)];
  assert.deepEqual(noteMovement(chord, -4, -12, 8), { beats: -0.5, semitones: -1 });
  assert.deepEqual(noteMovement(chord, 4, 12, 8), { beats: 1, semitones: 7 });
  assert.deepEqual(noteMovement([make(127, 7, 1)], 1, 12, 8), { beats: 0, semitones: 0 });
  assert.deepEqual(noteMovement([make(0, 0)], -1, -12, 8), { beats: 0, semitones: 0 });
});
