import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialRegions, createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import { buildSyncPayload, engineBridge } from './tauriBridge';
import { hasSpanOverlap } from '../utils/timelineLayout';

const state = useDawStore.getState;
const snapshot = () => ({
  ...state(), bundleDir: null, playheadBeats: engineBridge.getLatestFrame().playheadBeats,
});
engineBridge.bindStateProvider(snapshot);
engineBridge.subscribeMidi(event => state().handleIncomingMidiEvent(event));

function begin(beat: number, regions = createInitialRegions()) {
  useDawStore.setState({
    regions, tracks: createInitialTracks(), isRecording: false, isPlaying: false,
    selectedTrackId: 'trk_drums', selectedRegionId: 'reg_drums_2', totalBars: 16,
    hasUnsavedChanges: false,
  });
  state().seekToBeat(beat);
  state().toggleRecord();
  assert.equal(state().isRecording, true);
}

function play(beat: number, pitch: number) {
  state().seekToBeat(beat);
  state().triggerVirtualMidiNote(pitch, 92, true);
  state().triggerVirtualMidiNote(pitch, 0, false);
}

test('record into Groove B, keep Groove A intact and restore the note on reopen', () => {
  const regions = createInitialRegions();
  const [a, b] = regions;
  begin(10, regions);
  play(10, 60);
  state().togglePlay(); // Space finalizes recording
  assert.equal(state().isRecording, false);
  assert.equal(state().regions[0], a);
  assert.equal(state().regions[1].midiNotes!.length, b.midiNotes!.length + 1);
  assert.equal(state().hasUnsavedChanges, true);
  assert.equal(state().importMonoBundleJson(JSON.stringify(state().exportMonoBundleJson())).ok, true);
  const synced = buildSyncPayload(snapshot()).regions.find(region => region.id === b.id)!;
  assert.deepEqual(synced.midi_notes.at(-1), { pitch: 60, start_beat: 2, duration_beats: 0.5, velocity: 92 });
});

test('a single pass follows the playhead across adjacent clips and a loop wrap', () => {
  begin(7.75);
  play(7.75, 61);
  play(8, 62);
  play(0, 63);
  state().stop();
  const [a, b] = state().regions;
  assert.deepEqual(a.midiNotes!.slice(-2).map(n => [n.pitch, n.startBeat, n.durationBeats]),
    [[61, 7.75, 0.25], [63, 0, 0.5]]);
  assert.equal(b.midiNotes!.at(-1)!.pitch, 62);
  assert.equal(b.midiNotes!.at(-1)!.startBeat, 0);
});

test('punching in at the end and playing beyond a fresh clip never overwrites earlier material', () => {
  const [a, b] = createInitialRegions();
  begin(16, [a, b]);
  play(16, 64);
  play(24.5, 65);
  state().stop();
  const clips = state().regions;
  assert.equal(clips[0], a);
  assert.equal(clips[1], b);
  assert.equal(hasSpanOverlap(clips), false);
  const times = clips.slice(2).flatMap(clip => clip.midiNotes!.map(n => [n.pitch, clip.startBeat + n.startBeat]));
  assert.deepEqual(times, [[64, 16], [65, 24.5]]);
});

test('an empty recording clip fits inside a fractional gap without covering either neighbor', () => {
  const [a, b] = createInitialRegions();
  a.durationBeats = 7.5;
  begin(7.75, [b, a]);
  play(7.75, 66);
  state().stop();
  assert.equal(hasSpanOverlap(state().regions), false);
  const gap = state().regions.find(r => r.id === state().selectedRegionId)!;
  assert.equal(gap.startBeat, 7.5);
  assert.equal(gap.durationBeats, 0.5);
  assert.equal(gap.midiNotes![0].startBeat, 0.25);
  assert.equal(gap.midiNotes![0].durationBeats, 0.25);
  state().clearToast();
});
