import test from 'node:test';
import assert from 'node:assert/strict';
import type { MidiNote } from '../types/daw';
import {
  applyVelocityPreset,
  applyVelocityRamp,
  applyVelocityStroke,
  parseMidiBytes,
  velocityToHardwareColor,
} from './midiVelocity';

const sampleNotes: MidiNote[] = [
  { id: 'n1', pitch: 60, startBeat: 0, durationBeats: 1, velocity: 80 },
  { id: 'n2', pitch: 63, startBeat: 1, durationBeats: 1, velocity: 80 },
  { id: 'n3', pitch: 67, startBeat: 2, durationBeats: 1, velocity: 80 },
  { id: 'n4', pitch: 70, startBeat: 3, durationBeats: 1, velocity: 80 },
  { id: 'n5', pitch: 72, startBeat: 4, durationBeats: 1, velocity: 80 },
];

test('applyVelocityRamp interpolates linear, exponential, and reversed ramps cleanly', () => {
  const linear = applyVelocityRamp(sampleNotes, 0, 40, 4, 120, 'linear');
  assert.deepEqual(
    linear.map((n) => n.velocity),
    [40, 60, 80, 100, 120],
  );

  // Reversed drag direction (from beat 4 down to beat 0) produces identical gradient
  const reversed = applyVelocityRamp(sampleNotes, 4, 120, 0, 40, 'linear');
  assert.deepEqual(
    reversed.map((n) => n.velocity),
    [40, 60, 80, 100, 120],
  );

  // Exponential curve stays lower in the middle than linear
  const exp = applyVelocityRamp(sampleNotes, 0, 40, 4, 120, 'exp');
  assert.ok(exp[2].velocity < linear[2].velocity);

  // Respects selection subset
  const subset = applyVelocityRamp(sampleNotes, 0, 30, 4, 126, 'linear', new Set(['n2', 'n4']));
  assert.equal(subset[0].velocity, 80);
  assert.equal(subset[1].velocity, 54);
  assert.equal(subset[2].velocity, 80);
  assert.equal(subset[3].velocity, 102);
  assert.equal(subset[4].velocity, 80);
});

test('applyVelocityStroke maps freehand curve samples accurately to notes in span', () => {
  const stroked = applyVelocityStroke(
    sampleNotes,
    [
      { beat: 0, velocity: 50 },
      { beat: 2, velocity: 120 },
      { beat: 4, velocity: 60 },
    ],
    0.1,
  );
  assert.deepEqual(
    stroked.map((n) => n.velocity),
    [50, 85, 120, 90, 60],
  );
});

test('applyVelocityPreset shapes crescendo, decrescendo, accent, and compress', () => {
  const cresc = applyVelocityPreset(sampleNotes, 'crescendo');
  assert.ok(cresc[0].velocity < cresc[2].velocity && cresc[2].velocity < cresc[4].velocity);

  const decresc = applyVelocityPreset(sampleNotes, 'decrescendo');
  assert.ok(decresc[0].velocity > decresc[2].velocity && decresc[2].velocity > decresc[4].velocity);

  const accented = applyVelocityPreset(
    [
      { id: 'a', pitch: 60, startBeat: 0, durationBeats: 0.5, velocity: 70 },
      { id: 'b', pitch: 60, startBeat: 0.5, durationBeats: 0.5, velocity: 70 },
      { id: 'c', pitch: 60, startBeat: 2, durationBeats: 0.5, velocity: 70 },
    ],
    'accent',
  );
  assert.equal(accented[0].velocity, 116);
  assert.equal(accented[1].velocity, 66);
  assert.equal(accented[2].velocity, 116);

  const compressed = applyVelocityPreset(
    [
      { id: 'lo', pitch: 60, startBeat: 0, durationBeats: 1, velocity: 32 },
      { id: 'hi', pitch: 60, startBeat: 1, durationBeats: 1, velocity: 122 },
    ],
    'compress',
  );
  assert.equal(compressed[0].velocity, 62);
  assert.equal(compressed[1].velocity, 107);
});

test('parseMidiBytes handles NoteOn, zero-velocity NoteOff, CC, and 14-bit PitchBend', () => {
  assert.deepEqual(parseMidiBytes([0x90, 65, 108]), {
    kind: 'note_on',
    channel: 1,
    note: 65,
    velocity: 108,
  });
  assert.deepEqual(parseMidiBytes([0x90, 65, 0]), {
    kind: 'note_off',
    channel: 1,
    note: 65,
    velocity: 0,
  });
  assert.deepEqual(parseMidiBytes([0xb2, 64, 127]), {
    kind: 'control_change',
    channel: 3,
    controller: 64,
    value: 127,
  });
  assert.deepEqual(parseMidiBytes([0xe0, 0x00, 0x40]), {
    kind: 'pitch_bend',
    channel: 1,
    value: 0,
  });
  assert.equal(velocityToHardwareColor(120), '#F59E0B');
  assert.equal(velocityToHardwareColor(40), '#0E7490');
});
