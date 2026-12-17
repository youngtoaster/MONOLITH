import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialRegions, createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import type { MidiMonitorEvent } from '../types/daw';
import { buildSyncPayload, engineBridge } from './tauriBridge';
import { RecordedMidiKeys } from './midiGates';

const state = useDawStore.getState;
const snapshot = () => ({ ...state(), bundleDir: null, playheadBeats: engineBridge.getLatestFrame().playheadBeats });
engineBridge.bindStateProvider(snapshot);

function begin(t: test.TestContext, beat = 0, cycle = false) {
  const regions = createInitialRegions();
  for (const clip of regions) if (clip.kind === 'midi') clip.midiNotes = [];
  useDawStore.setState({
    ...useDawStore.getInitialState(), tracks: createInitialTracks(), regions, bpm: 120,
    loopEnabled: cycle, loopStartBeat: 1, loopEndBeat: 4,
  }, true);
  state().seekToBeat(beat);
  state().toggleRecord();
  t.after(() => { state().stop(); state().clearToast(); });
}

function event(kind: MidiMonitorEvent['kind'], ms: number, note: number, channel = 1, port = 0) {
  state().handleIncomingMidiEvent({
    kind, timestampMs: ms, portName: 'Controller', portIndex: port, targetTrackId: 'trk_drums', channel,
    ...(kind === 'control_change' ? { controller: 64, value: note } : { note, velocity: kind === 'note_on' ? 92 : 0 }),
  });
}
const durations = () => state().regions[0].midiNotes!.map(note => note.durationBeats);

test('long and short notes preserve performed lengths through project reopen and engine sync', t => {
  begin(t);
  event('note_on', 0, 60);
  event('note_on', 20, 64);
  event('note_off', 120, 64);
  event('note_off', 1250, 60);
  state().togglePlay();
  assert.deepEqual(durations(), [2.5, 0.2]);
  assert.ok(state().importMonoBundleJson(JSON.stringify(state().exportMonoBundleJson())).ok);
  const synced = buildSyncPayload(snapshot()).regions[0].midi_notes;
  assert.deepEqual(synced.map(n => n.duration_beats), [2.5, 0.2]);
});

test('same pitch across ports and channels releases independently and retriggers close the earlier note', t => {
  begin(t);
  event('note_on', 20, 60);
  event('note_on', 100, 60, 2);
  event('note_on', 0, 60, 1, 2);
  event('note_off', 500, 60, 2);
  assert.deepEqual(state().midiRouting.activeNotes, [60]);
  event('note_on', 1020, 60);
  event('note_off', 1500, 60, 1, 2);
  event('note_off', 1120, 60);
  assert.deepEqual(state().midiRouting.activeNotes, []);
  assert.deepEqual(durations(), [2, 0.8, 3, 0.2]);
});

test('clip and cycle boundaries truncate held keys without creating notes in a different clip', t => {
  begin(t, 7.8);
  event('note_on', 50, 60);
  state().seekToBeat(8.5);
  event('note_off', 1050, 60);
  assert.deepEqual(durations(), [0.25]);
  assert.equal(state().regions[1].midiNotes!.length, 0);
  state().stop();
  begin(t, 3.95, true);
  event('note_on', 100, 62);
  state().seekToBeat(1.2);
  event('note_off', 500, 62);
  assert.equal(state().regions[0].midiNotes![0].startBeat, 3.75);
  assert.deepEqual(durations(), [0.25]);
});

test('Space and Panic finalize held keys at the playhead and late releases cannot change the result', t => {
  begin(t, 1);
  event('note_on', 123, 60);
  state().seekToBeat(2.75);
  state().sendMidiPanic();
  event('note_on', 1600, 62);
  state().seekToBeat(5);
  state().togglePlay();
  event('note_off', 5000, 62);
  assert.deepEqual(durations(), [1.75, 2.25]);
});

test('a sustain pedal holds only its own channel and leaves released notes at pedal-up', t => {
  begin(t);
  event('control_change', 0, 127);
  event('note_on', 100, 60);
  event('note_on', 100, 62, 2);
  event('note_off', 200, 60);
  event('note_off', 200, 62, 2);
  event('control_change', 1100, 0);
  assert.deepEqual(durations(), [2, 0.2]);
});

test('the engine does not schedule half-beat draft notes over a held live voice', () => {
  const regions = createInitialRegions();
  const note = regions[0].midiNotes![0];
  const keys = new RecordedMidiKeys();
  const press: MidiMonitorEvent = {
    kind: 'note_on', channel: 1, timestampMs: 100, note: note.pitch, velocity: 76,
    portName: 'Input', targetTrackId: regions[0].trackId,
  };
  keys.press(press, regions[0].id, note.id, 0, 120, Infinity);
  const filtered = keys.playback(regions);
  assert.deepEqual(filtered[0].midiNotes, regions[0].midiNotes!.slice(1));
  assert.equal(filtered[1], regions[1]);
  assert.equal(keys.playback(regions), filtered);
  const released = keys.release(regions, 2, { ...press, kind: 'note_off', timestampMs: 1100 });
  assert.equal(keys.playback(released), released);
  assert.equal(released[0].midiNotes![0].durationBeats, 2);
});

test('changing the instrument by routing, track, or clip closes pending gates before later releases', t => {
  for (const action of ['routing', 'track', 'region', 'selection']) {
    begin(t, 1);
    event('note_on', 100, 67);
    state().seekToBeat(2.75);
    const bass = state().regions.find(r => r.trackId === 'trk_808')!;
    if (action === 'routing') state().updateMidiRouting({ activeTrackId: 'trk_808' });
    if (action === 'track') state().selectTrack('trk_808');
    if (action === 'region') state().selectRegion(bass.id);
    if (action === 'selection') state().setSelectedRegions([bass.id]);
    assert.equal(state().midiRouting.activeTrackId, 'trk_808');
    assert.deepEqual(state().midiRouting.activeNotes, []);
    event('note_off', 3200, 67);
    assert.deepEqual(durations(), [1.75], action);
    state().stop();
  }
});

test('channel All Notes Off flushes that performance without muting another input display', t => {
  begin(t);
  event('control_change', 5, 127);
  event('note_on', 100, 60);
  event('note_on', 200, 62, 2);
  state().handleIncomingMidiEvent({
    kind: 'control_change', channel: 1, timestampMs: 600, controller: 123, value: 0,
    portName: 'Controller', portIndex: 0, targetTrackId: 'trk_drums',
  });
  assert.deepEqual(state().midiRouting.activeNotes, [62]);
  assert.equal(state().midiRouting.sustainDown, false);
  event('note_off', 1200, 62, 2);
  assert.deepEqual(durations(), [1, 2]);
});
