import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialRegions } from '../data/defaultSession';
import type { MidiNote } from '../types/daw';
import { applyMidiHumanize, applyMidiQuantize } from './dawMath';

const note = (id: string, startBeat: number, pitch = 42, durationBeats = 0.1): MidiNote =>
  ({ id, pitch, startBeat, durationBeats, velocity: 100 });

test('all 24 groove hits stay playable on every quantize grid, including the final pickup', () => {
  const drums = createInitialRegions()[0].midiNotes!;
  for (const step of [1, 0.5, 0.25]) {
    const moved = applyMidiQuantize(drums, step, 1, { clipBeats: 8 });
    assert.equal(moved.length, 24);
    assert.equal(moved.at(-1)?.startBeat, 7.75);
    assert.equal(new Set(moved.map(n => n.pitch + ':' + n.startBeat)).size, 24);
    for (const n of moved) assert.ok(n.startBeat >= 0 && n.startBeat + n.durationBeats <= 8);
  }
  assert.equal(applyMidiQuantize(drums, 0.5, 1, { clipBeats: 8 }), drums, 'unchanged region retains identity');
});

test('quantizing preserves note order, selection, same-pitch repeats and independent chords', () => {
  const originals = [note('drumB', 0.5), note('other', 0.26, 60), note('drumA', 0.36), note('bass', 0.43, 36)];
  const selectedIds = new Set(['drumA', 'bass']);
  const result = applyMidiQuantize(originals, 0.5, 1, { clipBeats: 1, selectedIds });
  assert.deepEqual(result.map(n => n.id), originals.map(n => n.id));
  assert.equal(result[0], originals[0]);
  assert.equal(result[1], originals[1]);
  assert.equal(result[2].startBeat, 0.36);
  assert.equal(result[3].startBeat, 0.5);
  assert.equal(originals[3].startBeat, 0.43);
});

test('partial quantize respects held notes and does not round away fine timing', () => {
  const source = [note('ring', 0.8, 64, 0.2), note('pickup', 0.041871, 71)];
  assert.equal(applyMidiQuantize(source, 0.5, 0), source);
  assert.equal(applyMidiQuantize(source, 0.5, 0.5, { clipBeats: 1 })[0].startBeat, 0.8);
  assert.equal(applyMidiQuantize(source, 0.0625)[1].startBeat, 0.0625);
  assert.equal(applyMidiQuantize([note('swing', 0.3125)], 0.5, 0.5)[0].startBeat, 0.40625);
});

test('humanize respects selected note bounds, soft dynamics and consecutive retriggers', () => {
  const held = { ...note('held', 0.25, 48, 0.75), velocity: 3 };
  const source = [note('a', 0, 48, 0.25), held, note('b', 0.2, 36)];
  const selectedIds = new Set(['held', 'b']);
  for (let seed = 0; seed < 200; seed++) {
    const result = applyMidiHumanize(source, 0.1, 0, seed, { clipBeats: 1, selectedIds });
    assert.equal(result[0], source[0]);
    assert.deepEqual(result[1], held);
    assert.ok(result[2].startBeat >= 0.1 && result[2].startBeat <= 0.3);
  }
});
