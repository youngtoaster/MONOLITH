import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialRegions, createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import type { TimelineRegion } from '../types/daw';
import { buildSyncPayload } from './tauriBridge';

const state = useDawStore.getState;
const drums = 'reg_drums_1';
const bass = 'reg_808_1';
const clip = (id: string) => state().regions.find(r => r.id === id)!;
const sent = (id: string) => buildSyncPayload({ ...state(), bundleDir: null, playheadBeats: 0 })
  .regions.find(r => r.id === id)!;
function begin(t: test.TestContext, regions = createInitialRegions()) {
  useDawStore.setState({
    ...useDawStore.getInitialState(), tracks: createInitialTracks(), regions,
  }, true);
  t.after(() => { state().stop(); state().clearToast(); });
}
function roundTrip() {
  const json = JSON.stringify(state().exportMonoBundleJson());
  assert.ok(state().importMonoBundleJson(json).ok);
}
function positions(r: TimelineRegion) {
  return (r.midiNotes ?? []).map(n => [n.pitch, n.startBeat, n.durationBeats, n.velocity]);
}

test('left trim keeps subsequent hits on their original beats, even after save and re-extension', t => {
  begin(t);
  const original = sent(drums).midi_notes;
  const adjacent = clip('reg_drums_2');
  state().trimRegionEdge(drums, 'left', 2);
  const shortened = sent(drums);
  assert.deepEqual(shortened.midi_notes.filter(n => n.pitch === 38).map(n => shortened.start_beat + n.start_beat), [2, 6]);
  assert.deepEqual(shortened.midi_notes, original.filter(n => n.start_beat >= 2).map(n => ({ ...n, start_beat: n.start_beat - 2 })));
  assert.equal(clip('reg_drums_2'), adjacent);
  roundTrip();
  state().trimRegionEdge(drums, 'left', 0);
  assert.deepEqual(sent(drums).midi_notes, original);
});

test('trimming both ends clips the sounding interval but preserves pitch and velocity edits on reveal', t => {
  begin(t);
  const original = sent(bass).midi_notes;
  state().trimRegionEdge(bass, 'left', 1);
  state().trimRegionEdge(bass, 'right', 5);
  assert.deepEqual(positions(clip(bass)), [[41, 0, 1.5, 112], [41, 2, 0.9, 102], [37, 3, 1, 108]]);
  state().updateMidiNote(bass, 'b1', { pitch: 53, velocity: 75 });
  state().deleteMidiNote(bass, 'b3');
  roundTrip();
  state().trimRegionEdge(bass, 'right', 16);
  state().trimRegionEdge(bass, 'left', 0);
  assert.deepEqual(sent(bass).midi_notes, [
    { ...original[0], pitch: 53, velocity: 75 }, original[1], ...original.slice(3),
  ]);
});

test('hidden notes follow clip movement; undo, redo and duplication keep independent source material', t => {
  begin(t);
  const original = sent(bass).midi_notes;
  state().trimRegionEdge(bass, 'right', 4);
  assert.equal(sent(bass).midi_notes.length, 2);
  state().undo();
  assert.deepEqual(sent(bass).midi_notes, original);
  state().redo();
  state().duplicateRegion(bass);
  const copy = state().selectedRegionId!;
  state().moveRegion(copy, 24);
  state().trimRegionEdge(copy, 'right', 40);
  assert.deepEqual(sent(copy).midi_notes, original);
  state().trimRegionEdge(bass, 'right', 16);
  assert.deepEqual(sent(bass).midi_notes, original);
  const ids = new Set(clip(copy).midiNotes!.map(n => n.id));
  assert.ok(clip(bass).midiNotes!.every(n => !ids.has(n.id)));
});

test('a held note split at beat 2 gets an independent half-beat tail in the right clip', t => {
  begin(t);
  const original = sent(bass).midi_notes;
  state().splitRegionAtBeat(bass, 2);
  const right = state().selectedRegionId!;
  assert.deepEqual(positions(clip(bass)), [[41, 0, 2, 112]]);
  assert.deepEqual(positions(clip(right)).slice(0, 2), [[41, 0, 0.5, 112], [41, 1, 0.9, 102]]);
  assert.notEqual(clip(bass).midiNotes![0].id, clip(right).midiNotes![0].id);
  state().undo();
  assert.deepEqual(sent(bass).midi_notes, original);
  state().redo();
  roundTrip();
  assert.equal(sent(right).midi_notes[0].duration_beats, 0.5);
});

test('notes exactly on a cut are never duplicated; splitting a trimmed clip retains only its outer handles', t => {
  begin(t);
  state().trimRegionEdge(bass, 'left', 3);
  state().trimRegionEdge(bass, 'right', 12);
  state().splitRegionAtBeat(bass, 4);
  const right = state().selectedRegionId!;
  assert.deepEqual(positions(clip(bass)), [[41, 0, 0.9, 102]]);
  assert.deepEqual(positions(clip(right)), [[37, 0, 3.5, 108], [39, 4, 2.75, 108], [39, 7, 0.9, 98]]);
  state().trimRegionEdge(bass, 'left', 0);
  state().trimRegionEdge(right, 'right', 16);
  assert.equal(clip(bass).midiNotes!.length, 2);
  assert.equal(clip(right).midiNotes!.length, 4);
});

test('an active MIDI take cannot be cut out from under a held key', t => {
  begin(t);
  state().seekToBeat(0);
  state().toggleRecord();
  state().handleIncomingMidiEvent({
    kind: 'note_on', note: 60, velocity: 92, channel: 1, timestampMs: 10,
    portName: 'Keyboard', targetTrackId: 'trk_drums',
  });
  const before = clip(drums);
  state().trimRegionEdge(drums, 'left', 1);
  state().splitRegionAtBeat(drums, 2);
  assert.equal(clip(drums), before);
  state().seekToBeat(1.5);
  state().stop();
  assert.equal(clip(drums).midiNotes!.at(-1)?.durationBeats, 1.5);
  state().trimRegionEdge(drums, 'left', 1);
  assert.equal(clip(drums).startBeat, 1);
});

test('fractional MIDI splits keep adjacent bounds, source offset and emitted note timing', t => {
  begin(t);
  const base = clip(bass);
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
  for (const startBeat of [0.003, 3.127, 11 / 3]) {
    const offsetBeats = 0.137;
    const durationBeats = 3.583;
    const original = {
      ...base, startBeat, offsetBeats, durationBeats,
      midiNotes: [
        { id: 'cross', pitch: 60, velocity: 88, startBeat: 0.3125, durationBeats: 2 },
        { id: 'late', pitch: 62, velocity: 96, startBeat: 2.709, durationBeats: 0.341 },
      ],
    };
    useDawStore.setState({ regions: [original] });
    const before = sent(bass);
    const requested = startBeat + 1.1379;
    const split = Math.round(requested * 100) / 100; // existing split snapping
    state().splitRegionAtBeat(bass, requested);
    const rightId = state().selectedRegionId!;
    const left = sent(bass);
    const right = sent(rightId);
    near(left.start_beat + left.duration_beats, split);
    near(right.start_beat, split);
    near(right.start_beat + right.duration_beats, startBeat + durationBeats);
    near(clip(rightId).offsetBeats, offsetBeats + split - startBeat);
    near(left.midi_notes[0].start_beat + left.midi_notes[0].duration_beats, split - startBeat);
    near(right.midi_notes[0].start_beat, 0);
    near(right.midi_notes[0].duration_beats + left.midi_notes[0].duration_beats, 2);
    near(right.start_beat + right.midi_notes[1].start_beat, startBeat + 2.709);

    state().splitRegionAtBeat(rightId, 100); // unchanged midpoint fallback, rounded once
    const lastId = state().selectedRegionId!;
    const middle = sent(rightId);
    const last = sent(lastId);
    near(last.start_beat, Math.round((split + right.duration_beats / 2) * 100) / 100);
    near(middle.start_beat + middle.duration_beats, last.start_beat);
    near(last.start_beat + last.duration_beats, startBeat + durationBeats);
    for (const item of [left, middle, last]) {
      assert.ok(item.duration_beats > 0);
      for (const note of item.midi_notes) {
        assert.ok(note.start_beat >= 0 && note.duration_beats > 0);
        assert.ok(note.start_beat + note.duration_beats <= item.duration_beats + 1e-9);
      }
    }
    state().undo();
    assert.deepEqual(sent(rightId), right);
    state().undo();
    assert.deepEqual(sent(bass), before);
    state().redo();
    state().redo();
    assert.deepEqual(sent(lastId), last);
    assert.equal(original.midiNotes[0].durationBeats, 2);
  }
});
