import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialRegions, createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';

const state = useDawStore.getState;

function resetSession() {
  useDawStore.setState({
    tracks: createInitialTracks(),
    regions: createInitialRegions(),
    selectedTrackId: 'trk_vox',
    selectedTrackIds: ['trk_vox'],
    openPluginWindows: [],
  });
}

test('transferPlugin moves or Shift-copies plugins across tracks with full settings and Undo', () => {
  resetSession();
  const srcTrack = state().tracks.find((t) => t.id === 'trk_vox')!;
  const dstTrackBefore = state().tracks.find((t) => t.id === 'trk_drums')!;
  const eq = srcTrack.inserts[0];

  // Tweak parameter and open window before moving
  state().setPluginParam('trk_vox', eq.id, 'scaleDb', 12);
  state().openPluginWindow('trk_vox', eq.id);
  const tunedScale = state().tracks.find((t) => t.id === 'trk_vox')!.inserts[0].params.scaleDb;
  assert.equal(tunedScale, 12);

  // Shift+Drag Copy to trk_drums -> keeps source and clones settings cleanly
  state().transferPlugin('trk_vox', eq.id, 'trk_drums', 0, true);
  assert.equal(state().tracks.find((t) => t.id === 'trk_vox')!.inserts.length, srcTrack.inserts.length);
  const copied = state().tracks.find((t) => t.id === 'trk_drums')!.inserts[0];
  assert.notEqual(copied.id, eq.id);
  assert.equal(copied.name, eq.name);
  assert.equal(copied.params.scaleDb, 12);

  // Undo reverts copy
  state().undo();
  assert.equal(state().tracks.find((t) => t.id === 'trk_drums')!.inserts.length, dstTrackBefore.inserts.length);

  // Plain Drag Move to trk_drums -> removes from source, preserves ID & open window trackId
  state().transferPlugin('trk_vox', eq.id, 'trk_drums', 1, false);
  assert.equal(state().tracks.find((t) => t.id === 'trk_vox')!.inserts.some((p) => p.id === eq.id), false);
  const moved = state().tracks.find((t) => t.id === 'trk_drums')!.inserts[1];
  assert.equal(moved.id, eq.id);
  assert.equal(moved.params.scaleDb, 12);
  assert.equal(state().openPluginWindows.find((w) => w.pluginId === eq.id)?.trackId, 'trk_drums');

  // Cannot drop onto VCA track
  state().addTrack('vca');
  const vca = state().tracks.find((t) => t.kind === 'vca')!;
  state().transferPlugin('trk_drums', eq.id, vca.id, 0, true);
  assert.equal(state().tracks.find((t) => t.id === vca.id)!.inserts.length, 0);
});

test('transferSend moves and Shift-copies sends safely without feedback', () => {
  resetSession();
  const srcTrack = state().tracks.find((t) => t.id === 'trk_vox')!;
  const aux = state().tracks.find((t) => t.kind === 'aux')!;
  if (srcTrack.sends.length === 0) {
    state().addSend('trk_vox', aux.id);
  }
  const send = state().tracks.find((t) => t.id === 'trk_vox')!.sends[0];

  // Shift+Copy send to trk_drums
  state().transferSend('trk_vox', send.id, 'trk_drums', true);
  assert.equal(state().tracks.find((t) => t.id === 'trk_vox')!.sends.some((s) => s.id === send.id), true);
  assert.equal(state().tracks.find((t) => t.id === 'trk_drums')!.sends.some((s) => s.targetBusId === send.targetBusId), true);

  // Move send to trk_808
  state().transferSend('trk_vox', send.id, 'trk_808', false);
  assert.equal(state().tracks.find((t) => t.id === 'trk_vox')!.sends.some((s) => s.id === send.id), false);
  assert.equal(state().tracks.find((t) => t.id === 'trk_808')!.sends.some((s) => s.targetBusId === send.targetBusId), true);
});

test('copySelectedRegionsToMoves and copyMidiNotesBatch support Shift+Drag copying cleanly', () => {
  resetSession();
  const drumClip = state().regions.find((r) => r.trackId === 'trk_drums')!;
  const countBefore = state().regions.length;
  state().copySelectedRegionsToMoves([{ regionId: drumClip.id, trackId: 'trk_drums', startBeat: 16 }]);
  assert.equal(state().regions.length, countBefore + 1);
  const copiedClip = state().regions.at(-1)!;
  assert.equal(copiedClip.startBeat, 16);
  assert.notEqual(copiedClip.id, drumClip.id);

  // Copy MIDI notes
  const beforeNotes = copiedClip.midiNotes?.length ?? 0;
  state().copyMidiNotesBatch(copiedClip.id, [{ pitch: 64, startBeat: 1, durationBeats: 0.5, velocity: 100 }]);
  const afterClip = state().regions.find((r) => r.id === copiedClip.id)!;
  assert.equal(afterClip.midiNotes!.length, beforeNotes + 1);
});
