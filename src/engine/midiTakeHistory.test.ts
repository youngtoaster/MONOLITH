import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialRegions, createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import { engineBridge } from './tauriBridge';

const state = useDawStore.getState;
engineBridge.bindStateProvider(() => ({
  ...state(), bundleDir: null, playheadBeats: engineBridge.getLatestFrame().playheadBeats,
}));
function begin(t: test.TestContext, beat = 0) {
  const regions = createInitialRegions().slice(0, 2);
  useDawStore.setState({
    ...useDawStore.getInitialState(), tracks: createInitialTracks(), regions, totalBars: 4, bpm: 120,
    selectedTrackId: 'trk_drums', selectedRegionId: regions[0].id, selectedRegionIds: [regions[0].id],
  }, true);
  state().seekToBeat(beat);
  state().toggleRecord();
  t.after(() => { state().stop(); state().clearToast(); });
  return regions;
}

function note(beat: number, pitch = 60, down = true) {
  state().seekToBeat(beat);
  state().handleIncomingMidiEvent({
    kind: down ? 'note_on' : 'note_off', timestampMs: beat * 500, note: pitch, velocity: down ? 90 : 0,
    portName: 'Controller', channel: 1, targetTrackId: 'trk_drums',
  });
}

test('one undo removes an entire pass across clips and redo includes the key held through Stop', t => {
  const initial = begin(t);
  note(1); note(2.5, 60, false);
  note(9, 62); state().seekToBeat(11.5);
  state().togglePlay();
  const recorded = state().regions;
  assert.equal(recorded[0].midiNotes!.at(-1)?.durationBeats, 1.5);
  assert.equal(recorded[1].midiNotes!.at(-1)?.durationBeats, 2.5);
  assert.match(state().undoLabel ?? '', /Record MIDI/);
  state().undo();
  assert.deepEqual(state().regions, initial);
  assert.equal(state().isRecording, false);
  assert.equal(state().canUndo, false);
  state().redo();
  assert.deepEqual(state().regions, recorded);
  assert.equal(state().isPlaying, false);
});

test('appending new clips restores the previous song length and a valid selection on undo', t => {
  const initial = begin(t, 16);
  note(16); note(16.5, 60, false);
  note(25); note(25.75, 60, false);
  state().stop();
  const recorded = state().regions;
  const expanded = state().totalBars;
  assert.equal(recorded.length, 4);
  assert.ok(expanded > 4);
  state().undo();
  assert.deepEqual(state().regions, initial);
  assert.equal(state().totalBars, 4);
  assert.ok(initial.some(r => r.id === state().selectedRegionId));
  state().redo();
  assert.deepEqual(state().regions, recorded);
  assert.equal(state().totalBars, expanded);
});

test('an edit during a pass keeps its own undo step without resurrecting a partial take', t => {
  const initial = begin(t);
  const title = state().projectTitle;
  note(1);
  state().setProjectTitle('Session edit');
  note(2, 60, false);
  state().stop();
  const recorded = state().regions;
  assert.equal(state().commandHistory.past.length, 2);
  state().undo();
  assert.deepEqual(state().regions, initial);
  assert.equal(state().projectTitle, 'Session edit');
  state().undo();
  assert.equal(state().projectTitle, title);
  assert.deepEqual(state().regions, initial);
  state().redo();
  assert.equal(state().projectTitle, 'Session edit');
  assert.deepEqual(state().regions, initial);
  state().redo();
  assert.deepEqual(state().regions, recorded);
});

test('an unfinished mixer gesture does not absorb the performance when Space stops recording', t => {
  const initial = begin(t);
  note(1);
  state().beginHistoryTransaction('Fader ride');
  const before = state().tracks[0].faderDb;
  state().updateTrack('trk_drums', { faderDb: -8.2 });
  state().seekToBeat(2);
  state().stop();
  state().commitHistoryTransaction();
  assert.equal(state().commandHistory.past.length, 2);
  state().undo();
  assert.equal(state().tracks[0].faderDb, -8.2);
  assert.deepEqual(state().regions, initial);
  state().undo();
  assert.equal(state().tracks[0].faderDb, before);
});

test('a silent pass in an existing clip leaves redo intact; a fresh take replaces only that redo', t => {
  begin(t);
  note(1); note(1.5, 60, false);
  state().stop();
  state().undo();
  assert.equal(state().canRedo, true);
  state().toggleRecord();
  state().stop();
  assert.equal(state().canRedo, true);
  state().toggleRecord();
  note(2, 64); note(3, 64, false);
  state().stop();
  assert.equal(state().canRedo, false);
  assert.equal(state().regions[0].midiNotes!.at(-1)?.pitch, 64);
});

test('a second take is an independent undo step and never removes the first', t => {
  const initial = begin(t);
  note(1); note(1.75, 60, false);
  state().stop();
  const first = state().regions;
  state().toggleRecord();
  note(2, 64); note(3, 64, false);
  state().stop();
  const second = state().regions;
  state().undo();
  assert.deepEqual(state().regions, first);
  state().undo();
  assert.deepEqual(state().regions, initial);
  state().redo();
  assert.deepEqual(state().regions, first);
  state().redo();
  assert.deepEqual(state().regions, second);
});

test('a velocity stroke can cross a MIDI arrival without deleting the live note or its undo step', t => {
  const [original] = begin(t);
  const snapshot = original.midiNotes!;
  const draw = (velocity: number) => state().updateMidiNotesBatch(original.id,
    snapshot.map((n, i) => i === 0 ? { ...n, velocity } : n), 'velocity', 'stroke');
  draw(80);
  note(1);
  note(2.5, 60, false);
  draw(70);
  state().stop();
  const captured = state().regions[0].midiNotes!;
  assert.equal(captured.length, 25);
  assert.equal(captured[0].velocity, 70);
  assert.equal(captured.at(-1)!.durationBeats, 1.5);
  state().undo();
  assert.equal(state().regions[0].midiNotes!.length, 24);
  assert.equal(state().regions[0].midiNotes![0].velocity, 70);
  state().undo();
  assert.deepEqual(state().regions[0], original);
  state().redo();
  state().redo();
  assert.deepEqual(state().regions[0].midiNotes, captured);
});

test('a note drag started before key release cannot restore the temporary half-beat duration', t => {
  const [original] = begin(t);
  note(1);
  const snapshot = state().regions[0].midiNotes!;
  assert.equal(snapshot.at(-1)?.durationBeats, 0.5);
  note(3, 60, false);
  state().updateMidiNotesBatch(original.id, snapshot.map((n, i) =>
    i === 0 ? { ...n, pitch: 37 } : n), 'move', 'drag');
  state().stop();
  assert.equal(state().regions[0].midiNotes![0].pitch, 37);
  assert.equal(state().regions[0].midiNotes!.at(-1)?.durationBeats, 2);
});

test('moving or deleting any live clip is blocked atomically until the take is finalized', t => {
  const [a, b] = begin(t);
  note(1);
  const captured = state().regions;
  state().deleteRegion(a.id);
  assert.deepEqual(state().regions, captured);
  state().setSelectedRegions([a.id, b.id]);
  state().deleteSelectedRegions();
  assert.deepEqual(state().regions, captured);
  state().moveRegion(a.id, 18);
  state().moveSelectedRegions([{ regionId: a.id, startBeat: 18 }, { regionId: b.id, startBeat: 26 }]);
  assert.deepEqual(state().regions, captured);
  assert.match(state().toastMessage ?? '', /Stop recording/);
  state().seekToBeat(3);
  state().stop();
  const completed = state().regions;
  state().deleteSelectedRegions();
  assert.equal(state().regions.length, 0);
  state().undo();
  assert.deepEqual(state().regions, completed);
});

test('deleting a live note cannot orphan the held key; normal notes remain editable', t => {
  const [a] = begin(t);
  note(1);
  const notes = state().regions[0].midiNotes!;
  const active = notes.at(-1)!.id;
  state().deleteMidiNote(a.id, active);
  assert.deepEqual(state().regions[0].midiNotes, notes);
  state().deleteMidiNote(a.id, new Set([notes[0].id, active]));
  assert.deepEqual(state().regions[0].midiNotes, notes);
  state().deleteMidiNote(a.id, notes[0].id);
  note(3, 60, false);
  state().stop();
  assert.equal(state().regions[0].midiNotes!.length, 24);
  assert.equal(state().regions[0].midiNotes!.at(-1)?.durationBeats, 2);
  state().deleteMidiNote(a.id, active);
  assert.equal(state().regions[0].midiNotes!.length, 23);
});

test('switching to a second armed instrument protects both recording destinations', t => {
  begin(t);
  note(1);
  state().updateTrack('trk_808', { recordArm: true });
  state().updateMidiRouting({ activeTrackId: 'trk_808' });
  state().handleIncomingMidiEvent({
    kind: 'note_on', timestampMs: 1000, note: 36, velocity: 100,
    portName: 'Controller', channel: 1, targetTrackId: 'trk_808',
  });
  const playing = state().regions;
  assert.ok(playing.some(r => r.trackId === 'trk_808'));
  state().deleteTrack('trk_808');
  state().deleteSelectedTracks(['trk_808', 'trk_pad']);
  assert.deepEqual(state().regions, playing);
  assert.ok(state().tracks.some(t => t.id === 'trk_pad'));
  state().stop();
  state().deleteTrack('trk_808');
  assert.ok(!state().tracks.some(t => t.id === 'trk_808'));
});

test('input filter, transpose and thru changes finalize held MIDI keys but velocity tweaks do not', t => {
  begin(t);
  note(1);
  state().updateMidiRouting({ velocityBias: -5 });
  assert.deepEqual(state().midiRouting.activeNotes, [60]);
  state().seekToBeat(2.25);
  state().updateMidiRouting({ channelFilter: 3 });
  assert.deepEqual(state().midiRouting.activeNotes, []);
  assert.equal(state().regions[0].midiNotes!.at(-1)?.durationBeats, 1.25);
  note(3);
  state().seekToBeat(4);
  state().updateMidiRouting({ transposeSemitones: 5 });
  assert.deepEqual(state().midiRouting.activeNotes, []);
  assert.equal(state().regions[0].midiNotes!.at(-1)?.durationBeats, 1);
  note(5);
  state().seekToBeat(6.5);
  state().updateMidiRouting({ midiThru: false });
  assert.deepEqual(state().midiRouting.activeNotes, []);
  assert.equal(state().regions[0].midiNotes!.at(-1)?.durationBeats, 1.5);
  state().stop();
  assert.deepEqual(state().regions[0].midiNotes!.slice(-3).map(n => n.durationBeats), [1.25, 1, 1.5]);
});
