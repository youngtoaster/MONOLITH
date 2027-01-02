import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialRegions, createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import { buildSyncPayload, engineBridge } from './tauriBridge';
import { dbToFaderNorm } from '../utils/dawMath';

const state = useDawStore.getState;

function resetTestProject(bars = 64) {
  useDawStore.setState({
    tracks: createInitialTracks(),
    regions: createInitialRegions(),
    totalBars: bars,
    timeSigNum: 4,
    isPlaying: false,
    isRecording: false,
    selectedTrackId: 'trk_vox',
    selectedTrackIds: ['trk_vox'],
    selectedRegionId: 'reg_vox_1',
    selectedRegionIds: ['reg_vox_1'],
    metronomeVolume: 1,
    hasUnsavedChanges: false,
  });
}

test('automation points work beyond 64 beats and reset cleanly with undo', () => {
  resetTestProject(64);
  state().upsertAutomationPoint('trk_vox', 120.5, 0.42);
  const track = state().tracks.find((t) => t.id === 'trk_vox')!;
  const added = track.automationLanes[0].points.find((p) => p.beat === 120.5);
  assert.ok(added, 'Expected automation point past beat 64');
  assert.equal(added.value, 0.42);

  state().clearTrackAutomation('trk_vox');
  const cleared = state().tracks.find((t) => t.id === 'trk_vox')!;
  assert.equal(cleared.automationLanes[0].points.length, 2);
  assert.equal(cleared.automationLanes[0].points[1].beat, 256);

  state().undo();
  const restored = state().tracks.find((t) => t.id === 'trk_vox')!;
  assert.ok(restored.automationLanes[0].points.some((p) => p.beat === 120.5));
});

test('Touch and Latch fader rides write live automation keyframes during playback', () => {
  resetTestProject(64);
  state().updateTrack('trk_vox', { automationMode: 'Touch', showAutomation: false });
  useDawStore.setState({ isPlaying: true });
  engineBridge.setPlayheadBeats(12.25);

  state().setTrackFaderLinked('trk_vox', -6.0);
  const updated = state().tracks.find((t) => t.id === 'trk_vox')!;
  assert.equal(updated.showAutomation, true);
  const pt = updated.automationLanes[0].points.find((p) => Math.abs(p.beat - 12.25) < 0.01);
  assert.ok(pt, 'Expected live Touch automation point at playhead beat');
  assert.equal(pt.value, Math.round(dbToFaderNorm(-6.0) * 100) / 100);
});

test('toggleReverseRegion and normalizeRegion sync to Rust engine, roundtrip .mono, and undo cleanly', () => {
  resetTestProject(32);
  const audioRegion = {
    ...createInitialRegions()[0],
    id: 'reg_audio_test',
    trackId: 'trk_vox',
    kind: 'audio' as const,
    name: 'Test Vox',
    clipGainDb: 0,
    peaks: [0.1, 0.25, 0.44668, 0.2],
    wavPath: 'audio/test.wav',
  };
  useDawStore.setState({
    regions: [...createInitialRegions(), audioRegion],
    selectedRegionId: 'reg_audio_test',
    selectedRegionIds: ['reg_audio_test'],
  });

  state().toggleReverseRegion('reg_audio_test');
  assert.equal(state().regions.find((r) => r.id === 'reg_audio_test')?.reversed, true);

  state().normalizeRegion('reg_audio_test');
  const norm = state().regions.find((r) => r.id === 'reg_audio_test')!;
  assert.equal(norm.clipGainDb, 6);

  const synced = buildSyncPayload({
    ...state(),
    bundleDir: null,
    playheadBeats: 0,
  }).regions.find((r) => r.id === 'reg_audio_test')!;
  assert.equal(synced.reversed, true);
  assert.equal(synced.clip_gain_db, 6);

  const bundleJson = JSON.stringify(state().exportMonoBundleJson());

  state().undo();
  assert.equal(state().regions.find((r) => r.id === 'reg_audio_test')?.clipGainDb, 0);
  state().undo();
  assert.equal(Boolean(state().regions.find((r) => r.id === 'reg_audio_test')?.reversed), false);

  assert.equal(state().importMonoBundleJson(bundleJson).ok, true);
  assert.equal(state().regions.find((r) => r.id === 'reg_audio_test')?.reversed, true);
  assert.equal(state().regions.find((r) => r.id === 'reg_audio_test')?.clipGainDb, 6);
});

test('metronomeVolume clamps [0, 1.5] and Master Bus supports adding and removing stock FX', () => {
  resetTestProject(32);
  state().setMetronomeVolume(2.0);
  assert.equal(state().metronomeVolume, 1.5);
  state().setMetronomeVolume(-0.4);
  assert.equal(state().metronomeVolume, 0);

  const masterBefore = state().tracks.find((t) => t.kind === 'master')!;
  const beforeCount = masterBefore.inserts.length;
  state().addStockPlugin(masterBefore.id, 'horizon-reverb');
  const masterAfterAdd = state().tracks.find((t) => t.kind === 'master')!;
  assert.equal(masterAfterAdd.inserts.length, beforeCount + 1);
  const inserted = masterAfterAdd.inserts.at(-1)!;
  assert.equal(inserted.kind, 'horizon-reverb');

  state().removePlugin(masterBefore.id, inserted.id);
  const masterAfterRemove = state().tracks.find((t) => t.kind === 'master')!;
  assert.equal(masterAfterRemove.inserts.length, beforeCount);
});
