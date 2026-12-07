import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findNonOverlappingStartBeat,
  hasSpanOverlap,
  resolveNonOverlappingMove,
  resolveNonOverlappingTrim,
  resolveSmartSplitBeat,
} from './timelineLayout';

test('findNonOverlappingStartBeat skips colliding sibling regions cleanly', () => {
  const trackRegions = [
    { id: 'r1', startBeat: 4, durationBeats: 16 }, // 4..20
    { id: 'r2', startBeat: 20, durationBeats: 10 }, // 20..30
  ];
  // Duplicating r1 prefers beat 20, which collides with r2 -> must jump to beat 30
  const slot = findNonOverlappingStartBeat(trackRegions, 16, 20);
  assert.equal(slot, 30);
  assert.equal(hasSpanOverlap([...trackRegions, { id: 'dup', startBeat: slot, durationBeats: 16 }]), false);

  // A small 4-beat clip fits cleanly in the gap before r1 at beat 0
  const earlySlot = findNonOverlappingStartBeat(trackRegions, 4, 0);
  assert.equal(earlySlot, 0);
});

test('resolveNonOverlappingMove clamps against neighbors and allows jumping past', () => {
  const r1 = { id: 'r1', startBeat: 4, durationBeats: 8 }; // 4..12
  const r2 = { id: 'r2', startBeat: 16, durationBeats: 8 }; // 16..24

  // Trying to drag r1 slightly into r2 (beat 10 -> 10..18) clamps flush at beat 8 (8..16)
  assert.equal(resolveNonOverlappingMove(r1, 10, [r1, r2]), 8);

  // Dragging r1 well past r2 (beat 23) jumps cleanly after r2 at beat 24
  assert.equal(resolveNonOverlappingMove(r1, 23, [r1, r2]), 24);

  // Free space move succeeds identically
  assert.equal(resolveNonOverlappingMove(r1, 2, [r1, r2]), 2);
});

test('resolveNonOverlappingTrim prevents edges from crossing sibling regions', () => {
  const r1 = { id: 'r1', startBeat: 4, durationBeats: 8 }; // 4..12
  const r2 = { id: 'r2', startBeat: 14, durationBeats: 6 }; // 14..20

  // Trimming r1 right edge past r2's start (to beat 18) stops at beat 14
  const trimmedRight = resolveNonOverlappingTrim(r1, 'right', 18, [r1, r2]);
  assert.equal(trimmedRight.startBeat, 4);
  assert.equal(trimmedRight.durationBeats, 10);

  // Trimming r2 left edge before r1's end (to beat 8) stops at beat 12
  const trimmedLeft = resolveNonOverlappingTrim(r2, 'left', 8, [r1, r2]);
  assert.equal(trimmedLeft.startBeat, 12);
  assert.equal(trimmedLeft.durationBeats, 8);
});

test('resolveSmartSplitBeat splits at playhead when inside region and midpoint when outside', () => {
  const reg = { startBeat: 4, durationBeats: 16 }; // 4..20
  assert.equal(resolveSmartSplitBeat(reg, 10), 10);
  assert.equal(resolveSmartSplitBeat(reg, 0), 12);
  assert.equal(resolveSmartSplitBeat(reg, 2), 12);
  assert.equal(resolveSmartSplitBeat(reg, 25), 12);
  assert.equal(resolveSmartSplitBeat({ startBeat: 0, durationBeats: 0.4 }, 0.2), null);
});

test('importing a long vocal stem at preferredBeat 0 starts at beat 0 on empty track', () => {
  const longVocalBeats = 320;
  const start = findNonOverlappingStartBeat([], longVocalBeats, 0);
  assert.equal(start, 0);
  const startAtBar5 = findNonOverlappingStartBeat([{ id: 'intro', startBeat: 0, durationBeats: 16 }], longVocalBeats, 0);
  assert.equal(startAtBar5, 16);
});
