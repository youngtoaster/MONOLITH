import test from 'node:test';
import assert from 'node:assert/strict';
import { DRUM_STEP_BEATS, noteOnStep, toggleDrumStep } from './drumGrid';

test('drum grid steps write and clear kit notes', () => {
  let notes = toggleDrumStep([], 36, 0, () => 'kick');
  notes = toggleDrumStep(notes, 42, 2, () => 'hat');
  assert.equal(noteOnStep(notes, 36, 0)?.id, 'kick');
  assert.equal(noteOnStep(notes, 42, 2)?.startBeat, 2 * DRUM_STEP_BEATS);
  notes = toggleDrumStep(notes, 36, 0, () => 'again');
  assert.equal(noteOnStep(notes, 36, 0), undefined);
  assert.equal(notes.length, 1);
});
