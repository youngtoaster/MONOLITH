import assert from 'node:assert/strict';
import test from 'node:test';
import type { MidiNote } from '../types/daw';
import {
  DEFAULT_HORIZONTAL_ZOOM,
  DEFAULT_VERTICAL_ZOOM,
  MAX_HORIZONTAL_ZOOM,
  MAX_VERTICAL_ZOOM,
  MIN_HORIZONTAL_ZOOM,
  MIN_VERTICAL_ZOOM,
  clampHorizontalZoom,
  clampVerticalZoom,
  computeMidiRegionScaleMetrics,
  computeScaledTrackHeight,
  computeWaveformScaleMetrics,
  horizontalZoomPercent,
  verticalZoomPercent,
} from './timelineZoom';

test('zoom clamp and percentage helpers enforce valid studio bounds', () => {
  assert.equal(clampHorizontalZoom(5), MIN_HORIZONTAL_ZOOM);
  assert.equal(clampHorizontalZoom(400), MAX_HORIZONTAL_ZOOM);
  assert.equal(clampHorizontalZoom(Number.NaN), DEFAULT_HORIZONTAL_ZOOM);

  assert.equal(clampVerticalZoom(0.1), MIN_VERTICAL_ZOOM);
  assert.equal(clampVerticalZoom(8), MAX_VERTICAL_ZOOM);
  assert.equal(clampVerticalZoom(Number.NaN), DEFAULT_VERTICAL_ZOOM);

  assert.equal(horizontalZoomPercent(DEFAULT_HORIZONTAL_ZOOM), 100);
  assert.equal(verticalZoomPercent(1.5), 150);
});

test('computeScaledTrackHeight scales proportionally with verticalZoom and clamps safely', () => {
  assert.equal(computeScaledTrackHeight(92, 1.0), 92);
  assert.equal(computeScaledTrackHeight(92, 1.5), 138);
  assert.equal(computeScaledTrackHeight(92, 0.65), 60);
  assert.equal(computeScaledTrackHeight(60, 0.65), 56);
  assert.equal(computeScaledTrackHeight(200, 2.4), 280);
});

test('computeWaveformScaleMetrics increases sample density, excursion, and guides as zoom rises', () => {
  const low = computeWaveformScaleMetrics(120, 42, 18, 0.7);
  const high = computeWaveformScaleMetrics(640, 140, 88, 2.0);

  assert.ok(high.sampleColumns > low.sampleColumns);
  assert.ok(high.amplitudeScale > low.amplitudeScale);
  assert.equal(low.showSubBeatGrid, false);
  assert.equal(high.showSubBeatGrid, true);
  assert.equal(low.showDbGuides, false);
  assert.equal(high.showDbGuides, true);
  assert.equal(high.showTransientTicks, true);
});

test('computeMidiRegionScaleMetrics scales note height and visual detail with zoom level', () => {
  const notes: MidiNote[] = [
    { id: 'n1', pitch: 53, startBeat: 0, durationBeats: 1, velocity: 100 },
    { id: 'n2', pitch: 60, startBeat: 1, durationBeats: 1, velocity: 82 },
    { id: 'n3', pitch: 65, startBeat: 2, durationBeats: 2, velocity: 118 },
  ];

  const compact = computeMidiRegionScaleMetrics(notes, 100, 36, 18, 0.65);
  const detailed = computeMidiRegionScaleMetrics(notes, 560, 160, 80, 2.0);

  assert.ok(detailed.noteHeightPx > compact.noteHeightPx);
  assert.ok(detailed.minNoteWidthPx >= compact.minNoteWidthPx);
  assert.equal(compact.showPitchGrid, false);
  assert.equal(detailed.showPitchGrid, true);
  assert.equal(compact.showNoteOutlines, false);
  assert.equal(detailed.showNoteOutlines, true);
});
