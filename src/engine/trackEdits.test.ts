import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialRegions, createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import type { TimelineRegion } from '../types/daw';
import { trimAudioContent } from './audioClipEdits';
import { trimMidiContent } from './midiClipEdits';

const state = useDawStore.getState;

function demo(t: test.TestContext) {
  const tracks = createInitialTracks();
  const regions = createInitialRegions();
  useDawStore.setState({
    ...useDawStore.getInitialState(), tracks, regions, selectedTrackId: tracks[0].id,
    selectedTrackIds: [tracks[0].id], selectedRegionId: regions[0].id, selectedRegionIds: [regions[0].id],
  }, true);
  t.after(() => state().clearToast());
  return { tracks, regions };
}

test('reorder preserves hidden mixer slots, selection and clip owners and skips no-op history', t => {
  const { tracks, regions } = demo(t);
  const [drums, bass, pad, vox, aux, master] = tracks;
  const order = [drums, aux, bass, pad, vox, master].map((track, index) => ({ ...track, index }));
  useDawStore.setState({ tracks: order });
  state().moveTimelineTrack(drums.id, bass.id, false);
  state().moveTimelineTrack(aux.id, drums.id, false);
  state().moveTimelineTrack(vox.id, master.id, true);
  assert.equal(state().tracks, order);
  assert.equal(state().commandHistory.past.length, 0);
  state().moveTimelineTrack(drums.id, pad.id, true);
  const ids = () => state().tracks.map(t => t.id);
  const moved = [bass, aux, pad, drums, vox, master].map(t => t.id);
  assert.deepEqual(ids(), moved);
  assert.ok(state().tracks.every((track, i) => track.index === i));
  assert.equal(state().regions, regions);
  assert.equal(state().selectedTrackId, drums.id);
  assert.equal(state().commandHistory.past.length, 1);
  state().undo();
  assert.deepEqual(ids(), order.map(t => t.id));
  state().redo();
  assert.deepEqual(ids(), moved);
});

test('full duplicate keeps clip placement and independently editable notes, including trimmed notes', async t => {
  const { tracks, regions } = demo(t);
  const [drums] = tracks;
  const original = regions[0];
  const trimmed = { ...original, ...trimMidiContent(original, 0, 4), durationBeats: 4 };
  const before = [trimmed, ...regions.slice(1)];
  useDawStore.setState({ regions: before, midiRouting: { ...state().midiRouting, activeTrackId: drums.id } });
  await state().duplicateTrack(drums.id, true);
  const copy = state().tracks[1];
  assert.notEqual(copy.id, drums.id);
  assert.equal(copy.synthPatch, drums.synthPatch);
  assert.equal(copy.recordArm, false);
  assert.equal(drums.recordArm, true);
  assert.equal(state().midiRouting.activeTrackId, drums.id);
  const clips = state().regions.filter(r => r.trackId === copy.id);
  assert.deepEqual(clips.map(c => [c.startBeat, c.durationBeats]), [[0, 4], [8, 8]]);
  assert.notEqual(clips[0].id, original.id);
  assert.notEqual(clips[0].midiNotes![0].id, trimmed.midiNotes![0].id);
  assert.notEqual(clips[0].trimmedMidiNotes![0].note.id, trimmed.trimmedMidiNotes![0].note.id);
  assert.equal(state().selectedRegionId, clips[0].id);
  assert.deepEqual(state().selectedTrackIds, [copy.id]);
  assert.equal(state().commandHistory.past.length, 1);
  state().undo();
  assert.deepEqual(state().tracks, tracks);
  assert.deepEqual(state().regions, before);
  state().redo();
  assert.deepEqual(state().tracks[1], copy);
  assert.deepEqual(state().regions.slice(before.length), clips);
});

test('settings duplicate preserves mix, routing, automation and independent inserts with an empty lane', async t => {
  const { tracks, regions } = demo(t);
  const vocal = { ...tracks[3], recordArm: true, inputMonitor: true, groupId: 'A', outputBusId: 'aux_fx' };
  vocal.inserts[0].sidechainSourceId = vocal.id;
  useDawStore.setState({ tracks: tracks.map(t => t.id === vocal.id ? vocal : t) });
  await state().duplicateTrack(vocal.id, false);
  const copy = state().tracks[4];
  assert.equal(copy.name, 'Lead Vocal Copy');
  assert.equal(copy.recordArm || copy.inputMonitor, false);
  assert.equal(copy.groupId, null);
  assert.equal(copy.inputSource, vocal.inputSource);
  assert.equal(copy.outputBusId, vocal.outputBusId);
  assert.equal(copy.sends[0].targetBusId, vocal.sends[0].targetBusId);
  assert.notEqual(copy.sends[0].id, vocal.sends[0].id);
  assert.notEqual(copy.automationLanes[0].points[0].id, vocal.automationLanes[0].points[0].id);
  assert.equal(copy.automationLanes[0].points[0].value, vocal.automationLanes[0].points[0].value);
  assert.equal(copy.inserts[0].sidechainSourceId, copy.id);
  assert.notEqual(copy.inserts[0].id, vocal.inserts[0].id);
  assert.notEqual(copy.inserts[0].eqBands, vocal.inserts[0].eqBands);
  assert.deepEqual(copy.inserts[0].eqBands, vocal.inserts[0].eqBands);
  assert.equal(state().regions, regions);
  assert.equal(state().selectedRegionId, null);
  assert.deepEqual(state().selectedRegionIds, []);
  assert.ok(state().tracks.every((track, i) => track.index === i));
  assert.equal(state().tracks.at(-1)?.kind, 'master');
  await state().duplicateTrack(vocal.id, false);
  assert.equal(state().tracks[4].name, 'Lead Vocal Copy 2');
});

test('audio copy reuses source media and keeps the visible comp linked to its own untrimmed takes', async t => {
  const { tracks, regions } = demo(t);
  const vocal = tracks[3];
  const clip: TimelineRegion = {
    ...regions[0], id: 'vocal', trackId: vocal.id, kind: 'audio', midiNotes: undefined,
    wavPath: 'audio/v.wav', sourceBeatId: 'beat', fadeInBeats: 0.5, durationBeats: 8,
    takeFolder: { expanded: false, activeCompName: 'Comp', takes: [
      { id: 'take', name: 'Take', recordedAt: '', color: vocal.color, peaks: [1, 0.5], transients: [], wavPath: 'audio/v.wav' },
    ], segments: [{ id: 'phrase', startBeat: 0, endBeat: 8, takeId: 'take' }] },
  };
  const trimmed = { ...clip, ...trimAudioContent(clip, 1, 4) };
  useDawStore.setState({ regions: [trimmed] });
  await state().duplicateTrack(vocal.id, true);
  const copy = state().regions[1];
  assert.equal(copy.wavPath, clip.wavPath);
  assert.equal(copy.sourceBeatId, clip.sourceBeatId);
  assert.equal(copy.fadeInBeats, clip.fadeInBeats);
  assert.equal(copy.offsetBeats, trimmed.offsetBeats);
  const folder = copy.takeFolder!;
  const id = folder.takes[0].id;
  assert.notEqual(id, 'take');
  assert.equal(folder.segments[0].takeId, id);
  assert.notEqual(folder.takes[0].peaks, trimmed.takeFolder!.takes[0].peaks);
  const full = trimAudioContent(copy, -1, 8).takeFolder!;
  assert.equal(full.takes[0].id, id);
  assert.equal(full.segments[0].takeId, id);
  assert.equal(full.segments[0].endBeat, 8);
});

test('duplicate ignores missing, non-arrange and recording tracks without changing history', async t => {
  const { tracks, regions } = demo(t);
  for (const id of ['missing', 'master', 'aux_fx']) await state().duplicateTrack(id, true);
  useDawStore.setState({ isRecording: true });
  await state().duplicateTrack(tracks[0].id, true);
  assert.equal(state().tracks, tracks);
  assert.equal(state().regions, regions);
  assert.equal(state().commandHistory.past.length, 0);
});
