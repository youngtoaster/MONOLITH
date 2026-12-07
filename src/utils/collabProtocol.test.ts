import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialRegions, createInitialTracks, DEFAULT_REFERENCE_TRACK, DEFAULT_SOURCE_BEATS } from '../data/defaultSession';
import type { DawHistorySnapshot } from './commandHistory';
import {
  applySnapshotDelta,
  computeSnapshotDelta,
  extractRoomCode,
  isValidRoomCode,
  sanitizeCursorPayload,
  sanitizeDisplayName,
  validateSnapshotDelta,
} from './collabProtocol';

function makeSnapshot(overrides: Partial<DawHistorySnapshot> = {}): DawHistorySnapshot {
  return {
    projectTitle: 'Collab Studio Session',
    bpm: 140,
    timeSigNum: 4,
    timeSigDen: 4,
    keyRoot: 'F',
    keyScale: 'Minor',
    totalBars: 16,
    loopEnabled: true,
    loopStartBeat: 0,
    loopEndBeat: 16,
    tracks: createInitialTracks(),
    regions: createInitialRegions(),
    sourceBeats: [...DEFAULT_SOURCE_BEATS],
    referenceTrack: { ...DEFAULT_REFERENCE_TRACK },
    ...overrides,
  };
}

test('room code validation and invite URL extraction enforce strict safe format', () => {
  assert.equal(isValidRoomCode('MONO-A1B2C3'), true);
  assert.equal(isValidRoomCode('abc'), false);
  assert.equal(isValidRoomCode('../etc/passwd'), false);
  assert.equal(isValidRoomCode('MONO 1234'), false);

  assert.equal(extractRoomCode('MONO-X9Y8Z7'), 'MONO-X9Y8Z7');
  assert.equal(
    extractRoomCode('https://studio.example.com/?session=MONO-X9Y8Z7&foo=bar'),
    'MONO-X9Y8Z7',
  );
  assert.equal(extractRoomCode('?session=MONO_998877'), 'MONO_998877');
  assert.equal(extractRoomCode('javascript:alert(1)'), null);
});

test('sanitizeDisplayName strips control chars and clamps length', () => {
  assert.equal(sanitizeDisplayName('  Alex\u0000\n  Producer  '), 'Alex Producer');
  assert.equal(sanitizeDisplayName('   ', 'Guest'), 'Guest');
  assert.equal(sanitizeDisplayName('A'.repeat(60)).length, 28);
});

test('sanitizeCursorPayload clamps normalized coordinates and validates timeline fields', () => {
  const valid = sanitizeCursorPayload({
    viewportX: 1.4,
    viewportY: -0.2,
    viewArea: 'timeline',
    timelineBeat: 12.34567,
    trackId: 'trk_drums',
    trackRelY: 0.4567,
  });
  assert.deepEqual(valid, {
    viewportX: 1,
    viewportY: 0,
    viewArea: 'timeline',
    timelineBeat: 12.346,
    trackId: 'trk_drums',
    trackRelY: 0.457,
  });

  assert.equal(sanitizeCursorPayload({ viewportX: 'bad', viewportY: 0.5 }), null);
});

test('computeSnapshotDelta emits only modified fields and applySnapshotDelta merges idempotently', () => {
  const s1 = makeSnapshot();
  const s2 = makeSnapshot({ bpm: 128, projectTitle: 'Late Night Mix' });

  assert.equal(computeSnapshotDelta(s1, s1), null);
  const delta = computeSnapshotDelta(s1, s2);
  assert.deepEqual(delta, { bpm: 128, projectTitle: 'Late Night Mix' });

  const mergedOnce = applySnapshotDelta(s1, delta!);
  const mergedTwice = applySnapshotDelta(mergedOnce, delta!);
  assert.equal(mergedOnce.bpm, 128);
  assert.equal(mergedOnce.projectTitle, 'Late Night Mix');
  assert.deepEqual(mergedTwice, mergedOnce);
});

test('validateSnapshotDelta ignores disallowed or malformed keys', () => {
  const sanitized = validateSnapshotDelta({
    bpm: 132,
    __proto__: { polluted: true },
    unknownField: 'drop-me',
    loopStartBeat: -50,
  });
  assert.deepEqual(sanitized, { bpm: 132 });
  assert.equal(validateSnapshotDelta({ bpm: 99999 }), null);
});
