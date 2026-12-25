import test from 'node:test';
import assert from 'node:assert/strict';
import { bandLabLengthWarning, placeBandLabStems, stemDisplayName, suggestBandLabTempo } from './bandlabImport';
import { createEmptyStudioTracks } from '../data/defaultSession';

const stem = (title: string, duration: number, bpm = 0, confidence = 0) => ({
  title, wav_relative_path: 'audio/' + title, peak_relative_path: 'peaks/' + title + '.peak',
  duration_seconds: duration, detected_bpm: bpm, confidence, sample_rate: 44100,
  bit_depth: 16, half_time_bpm: bpm / 2, double_time_bpm: bpm * 2,
  detected_key_root: 'C', detected_key_scale: 'Minor', key_confidence: 0,
  alt_key_root: 'C', alt_key_scale: 'Major', integrated_lufs: -14, peaks: [0.2], transients: [0.1],
});

test('BandLab stem names drop the download extension', () => {
  assert.equal(stemDisplayName('Night Drive - Lead Vocal.wav'), 'Night Drive - Lead Vocal');
  assert.equal(stemDisplayName('Beat.m4a'), 'Beat');
});

test('suggested tempo prefers a confident mixdown, then the strongest stem', () => {
  assert.equal(suggestBandLabTempo([stem('Vocal.wav', 120, 90, 0.1)], { detected_bpm: 142, confidence: 0.8 }), 142);
  assert.equal(suggestBandLabTempo([
    stem('Adlib.wav', 120, 70, 0.1),
    stem('Beat.wav', 120, 128, 0.7),
  ]), 128);
  assert.equal(suggestBandLabTempo([stem('Voice.wav', 12, 0, 0)]), 120);
});

test('trimmed BandLab stems warn before they are placed', () => {
  assert.equal(bandLabLengthWarning([stem('Beat.wav', 120), stem('Vocal.wav', 120.1)]), null);
  assert.match(bandLabLengthWarning([stem('Beat.wav', 120), stem('Hook.wav', 8)])!, /Hook/);
});

test('BandLab stems start together at the top of an empty studio', () => {
  const tracks = createEmptyStudioTracks();
  const placed = placeBandLabStems(
    { tracks, regions: [], bpm: 120, timeSigNum: 4, totalBars: 16 },
    [stem('Beat.wav', 16), stem('Lead Vocal.wav', 16)],
  );
  assert.equal(placed.regions.length, 2);
  assert.deepEqual(placed.regions.map(region => region.startBeat), [0, 0]);
  assert.equal(placed.regions[0].trackId, 'trk_aud_1');
  assert.equal(placed.tracks.find(track => track.id === 'trk_aud_1')?.name, 'Beat');
  assert.equal(placed.tracks.find(track => track.id === placed.regions[1].trackId)?.name, 'Lead Vocal');
});
