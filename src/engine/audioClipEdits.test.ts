import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import type { TimelineRegion } from '../types/daw';
import { buildSyncPayload, engineBridge } from './tauriBridge';
import { compGestureRange } from './vocalComp';

const state = useDawStore.getState;
const sync = () => buildSyncPayload({ ...state(), bundleDir: null, playheadBeats: 0 }).regions;
function begin(t: test.TestContext, patch: Partial<TimelineRegion> = {}) {
  const takes = ['a', 'b'].map((id, take) => ({
    id, name: 'Take ' + id, color: '#39ace1', recordedAt: '18:04', wavPath: 'audio/' + id + '.wav',
    peaks: Array.from({ length: 8 }, (_, i) => (take * 8 + i + 1) / 20),
    transients: take === 0 ? [0.25, 3.5, 6, 7] : [1, 2, 4, 6.5],
  }));
  const clip: TimelineRegion = {
    id: 'comp', trackId: 'trk_vox', name: 'Hook', kind: 'audio',
    startBeat: 4, durationBeats: 8, offsetBeats: 1.25,
    clipGainDb: 0, fadeInBeats: 0.25, fadeOutBeats: 0.75,
    fadeInCurve: 0, fadeOutCurve: 0, crossfadeOutBeats: 0, color: '#eaab3a', muted: false,
    wavPath: takes[1].wavPath, peaks: [0.05, 0.1, 0.55, 0.6, 0.65, 0.7, 0.35, 0.4],
    transients: [0.25, 2, 4, 6, 7], activeGates: [[0.5, 1.5], [3.5, 4.5], [6, 8]],
    stripSilenceThresholdDb: -42,
    takeFolder: {
      expanded: true, activeCompName: 'Comp A', takes,
      segments: [
        { id: 's1', startBeat: 0, endBeat: 2, takeId: 'a' },
        { id: 's2', startBeat: 2, endBeat: 6, takeId: 'b' },
        { id: 's3', startBeat: 6, endBeat: 8, takeId: 'a' },
      ],
    },
    ...patch,
  };
  useDawStore.setState({ ...useDawStore.getInitialState(), regions: [clip], tracks: createInitialTracks(),
    selectedRegionId: clip.id, selectedRegionIds: [clip.id] }, true);
  t.after(() => { state().stop(); state().clearToast(); });
  return clip;
}

function takes() {
  return sync().map(r => r.take_segments.map(s => [s.start_beat, s.end_beat, s.wav_path]));
}

test('a vocal comp drops at the exact target beat over another take and follows the destination through undo', t => {
  const original = begin(t);
  const source = state().tracks.find(track => track.id === original.trackId)!;
  const destination = { ...source, id: 'doubles', name: 'Doubles' };
  const other = { ...original, id: 'other', trackId: destination.id };
  useDawStore.setState({
    tracks: [source, destination], regions: [original, other],
    selectedTrackId: source.id, selectedTrackIds: [source.id],
  });
  const before = sync();
  const startBeat = 4.00625;
  state().moveRegion(original.id, startBeat, destination.id);
  assert.deepEqual(state().regions, [{ ...original, trackId: destination.id, startBeat }, other]);
  assert.deepEqual(sync(), [{ ...before[0], start_beat: startBeat, track_index: 1 }, before[1]]);
  assert.equal(state().selectedTrackId, destination.id);
  assert.deepEqual(state().selectedTrackIds, [destination.id]);
  state().moveRegion(original.id, 5.5);
  state().undo();
  assert.equal(state().regions[0].startBeat, startBeat, 'each drop is a separate command');
  state().undo();
  assert.deepEqual(sync(), before);
  assert.equal(state().selectedTrackId, source.id);
  assert.deepEqual(state().selectedTrackIds, [source.id]);
  state().redo();
  assert.equal(state().selectedTrackId, destination.id);
  assert.equal(sync()[0].start_beat, startBeat);
});

test('invalid or unchanged destinations leave the entire clip group and its history intact', t => {
  const original = begin(t);
  const second = { ...original, id: 'other', startBeat: 16 };
  useDawStore.setState({ regions: [original, second] });
  const before = state();
  for (const trackId of ['trk_drums', 'master', 'missing']) {
    state().moveSelectedRegions([
      { regionId: original.id, startBeat: 2 },
      { regionId: second.id, startBeat: 14, trackId },
    ]);
  }
  state().moveRegion(original.id, Number.NaN);
  state().moveRegion(original.id, original.startBeat);
  assert.equal(state().regions, before.regions);
  assert.equal(state().commandHistory, before.commandHistory);
  state().moveSelectedRegions([
    { regionId: original.id, startBeat: 0 },
    { regionId: second.id, startBeat: 400 },
  ]);
  assert.deepEqual(state().regions.map(r => r.startBeat), [0, 400]);
  assert.ok(state().totalBars * state().timeSigNum >= 408);
  state().undo();
  assert.deepEqual(state().regions, before.regions);
  assert.equal(state().totalBars, before.totalBars);
});

test('splitting a vocal comp preserves both take lanes, selected phrases, source offsets and gates', t => {
  const original = begin(t);
  const prior = sync();
  state().splitRegionAtBeat(original.id, 8);
  assert.deepEqual(takes(), [
    [[0, 2, 'audio/a.wav'], [2, 4, 'audio/b.wav']],
    [[0, 2, 'audio/b.wav'], [2, 4, 'audio/a.wav']],
  ]);
  const [left, right] = state().regions;
  assert.deepEqual(sync().map(r => [r.start_beat, r.duration_beats, r.offset_beats]), [[4, 4, 1.25], [8, 4, 5.25]]);
  assert.deepEqual(sync().map(r => r.active_gates), [[[0.5, 1.5], [3.5, 4]], [[0, 0.5], [2, 4]]]);
  assert.deepEqual(left.transients, [0.25, 2]);
  assert.deepEqual(right.transients, [0, 2, 3]);
  assert.deepEqual(right.takeFolder?.takes[0].transients, [2, 3]);
  assert.deepEqual(right.takeFolder?.takes[1].peaks, [0.65, 0.7, 0.75, 0.8]);
  assert.equal(right.takeFolder?.activeCompName, 'Comp A');
  assert.equal(right.takeFolder?.expanded, true);
  const after = sync();
  state().undo();
  assert.deepEqual(sync(), prior);
  state().redo();
  assert.deepEqual(sync(), after);
  const bundle = state().exportMonoBundleJson();
  assert.deepEqual([...bundle.directories.audio].sort(), ['audio/a.wav', 'audio/b.wav']);
  assert.ok(state().importMonoBundleJson(JSON.stringify(bundle)).ok);
  assert.deepEqual(sync(), after);
  const seg = right.takeFolder!.segments[0];
  state().setCompSegmentTake(right.id, seg.id, 'a');
  assert.deepEqual(sync()[0], after[0]);
  assert.equal(sync()[1].take_segments[0].wav_path, 'audio/a.wav');
  assert.deepEqual(state().regions[1].peaks, [0.25, 0.3, 0.35, 0.4]);
});

test('splitting exactly at a comp switch leaves no zero-length segment or spurious sound', t => {
  const original = begin(t, { activeGates: [[3, 6]] });
  state().splitRegionAtBeat(original.id, 6);
  assert.deepEqual(takes(), [[[0, 2, 'audio/a.wav']], [[0, 4, 'audio/b.wav'], [4, 6, 'audio/a.wav']]]);
  const [left, right] = sync();
  assert.ok(left.muted, 'empty gate arrays bypass strip silence in the engine');
  assert.equal(right.muted, false);
  assert.deepEqual(right.active_gates, [[1, 4]]);
});

test('ordinary ungated clips keep their boundaries and transient markers when split', t => {
  const original = begin(t, { activeGates: undefined, stripSilenceThresholdDb: undefined, takeFolder: undefined });
  state().splitRegionAtBeat(original.id, 5);
  assert.deepEqual(sync().map(r => r.muted), [false, false]);
  const [left, right] = state().regions;
  assert.deepEqual(left.peaks, [0.05, 0.05]);
  assert.deepEqual(right.peaks, original.peaks!.slice(1));
  assert.deepEqual(left.transients, [0.25]);
  assert.deepEqual(right.transients, [1, 3, 5, 6]);
});

test('an audio split retains the precise WAV offset and end of a non-grid recording', t => {
  const original = begin(t, { startBeat: 4.00625, durationBeats: 8.00125, offsetBeats: 0.0025 });
  state().splitRegionAtBeat(original.id, 8);
  const [left, right] = sync();
  assert.equal(left.start_beat + left.duration_beats, right.start_beat);
  assert.equal(left.offset_beats + left.duration_beats, right.offset_beats);
  assert.equal(right.start_beat + right.duration_beats, original.startBeat + original.durationBeats);
});

test('a sixteenth-note comp edit replaces only that syllable and undo restores the old phrase', t => {
  begin(t);
  const before = sync();
  state().swipeCompRange('comp', 'a', 2.5, 2.25);
  assert.deepEqual(takes(), [[
    [0, 2, 'audio/a.wav'], [2, 2.25, 'audio/b.wav'], [2.25, 2.5, 'audio/a.wav'],
    [2.5, 6, 'audio/b.wav'], [6, 8, 'audio/a.wav'],
  ]]);
  const changed = sync();
  state().undo();
  assert.deepEqual(sync(), before);
  assert.equal(state().canUndo, false);
  state().redo();
  assert.deepEqual(sync(), changed);
});

test('no-op swipes, invalid ranges and unknown takes cannot alter a saved comp or fill undo history', t => {
  const original = begin(t);
  state().swipeCompRange('comp', 'a', 0, 1);
  state().swipeCompRange('comp', 'a', 3, 3);
  state().swipeCompRange('comp', 'b', 10, 12);
  state().swipeCompRange('comp', 'b', -4, -2);
  state().swipeCompRange('comp', 'b', NaN, 4);
  state().swipeCompRange('comp', 'missing', 0, 8);
  state().setCompSegmentTake('comp', 's1', 'missing');
  state().setCompSegmentTake('comp', 's1', 'a');
  state().setCompSegmentTake('comp', 'unknown', 'b');
  assert.equal(state().regions[0], original);
  assert.equal(state().canUndo, false);
});

test('comp markers and peaks switch at the exact same boundary as playback', t => {
  begin(t);
  state().setCompSegmentTake('comp', 's3', 'b');
  const clip = state().regions[0];
  assert.deepEqual(clip.peaks, [0.05, 0.1, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8]);
  assert.deepEqual(clip.transients, [0.25, 2, 4, 6.5]);
  state().swipeCompRange('comp', 'a', 5, 12);
  assert.deepEqual(state().regions[0].transients, [0.25, 2, 4, 6, 7]);
  assert.equal(state().regions[0].takeFolder?.segments.at(-1)?.endBeat, 8);
});

test('swipe gestures work in either direction, respect meter and clamp to the final partial bar', () => {
  assert.deepEqual(compGestureRange(5.4, 5.4, 16, 4, 'bar'), [4, 8]);
  assert.deepEqual(compGestureRange(5.4, 5.4, 16, 3, 'bar'), [3, 6]);
  assert.deepEqual(compGestureRange(6.1, 6.1, 6.1, 3, 'bar'), [6, 6.1]);
  assert.deepEqual(compGestureRange(16, 16, 16, 4, 'bar'), [12, 16]);
  assert.deepEqual(compGestureRange(5.3, 11.8, 16, 4, 'beat'), [5, 12]);
  assert.deepEqual(compGestureRange(11.8, 5.3, 16, 4, 'beat'), [5, 12]);
  assert.deepEqual(compGestureRange(-5, 32, 16, 4, 'beat'), [0, 16]);
  assert.deepEqual(compGestureRange(9.3, 9.4, 16, 4, 'fine'), [9.25, 9.5]);
});

test('the signed waveform follows selected takes, their own offsets, zoom, and edits', async t => {
  const original = begin(t, { activeGates: undefined });
  original.takeFolder!.takes[0].sourceLeadBeats = 2;
  type Slice = { wavPath: string; offsetBeats: number; durationBeats: number; buckets: number };
  const reads: Slice[] = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { __TAURI_INTERNALS__: {
      async invoke(cmd: string, request: Slice) {
        if (cmd !== 'get_region_waveform') return;
        reads.push(request);
        const level = request.wavPath === 'audio/a.wav' ? 0.25 : 0.5;
        return {
          minPeaks: Array(request.buckets).fill(-level / 2), maxPeaks: Array(request.buckets).fill(level),
          rmsPeaks: Array(request.buckets).fill(level / 4), sampleRate: 44100,
          durationSeconds: request.durationBeats * 0.5,
        };
      },
    } },
  });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  const detail = (from = 0, to = 1) =>
    engineBridge.getRegionWaveform(state().regions[0], 120, 'Test.mono', 64, from, to);
  const all = await detail();
  assert.deepEqual(all.maxPeaks, [...Array(16).fill(0.25), ...Array(32).fill(0.5), ...Array(16).fill(0.25)]);
  assert.equal(all.minPeaks[0], -0.125);
  assert.equal(all.rmsPeaks[16], 0.125);
  assert.equal(all.durationSeconds, 4);
  assert.equal(all.sampleRate, 44100);
  assert.deepEqual(reads.map(r => [r.wavPath, r.offsetBeats, r.durationBeats]),
    [['audio/a.wav', 3.25, 8], ['audio/b.wav', 3.25, 4]]);
  reads.length = 0;
  const middle = await detail(0.25, 0.75);
  assert.deepEqual(middle.maxPeaks, Array(64).fill(0.5));
  assert.equal(middle.durationSeconds, 2);
  assert.deepEqual(reads.map(r => r.wavPath), ['audio/b.wav']);
  state().setCompSegmentTake(original.id, 's2', 'a');
  reads.length = 0;
  const switched = await detail(0.25, 0.75);
  assert.deepEqual(switched.maxPeaks, Array(64).fill(0.25));
  assert.deepEqual(reads.map(r => [r.wavPath, r.offsetBeats]), [['audio/a.wav', 5.25]]);
});

test('trimming a comp keeps phrase, gate and source timing; reopening and extending restores every lane', t => {
  const clip = begin(t);
  const original = sync();
  state().trimRegionEdge(clip.id, 'left', 7);
  assert.deepEqual(takes(), [[[0, 3, 'audio/b.wav'], [3, 5, 'audio/a.wav']]]);
  assert.equal(sync()[0].offset_beats, 4.25);
  assert.deepEqual(sync()[0].active_gates, [[0.5, 1.5], [3, 5]]);
  assert.deepEqual(state().regions[0].transients, [1, 3, 4]);
  assert.deepEqual(state().regions[0].peaks, clip.peaks!.slice(3));
  assert.deepEqual(state().regions[0].takeFolder!.takes[0].peaks, clip.takeFolder!.takes[0].peaks.slice(3));
  state().trimRegionEdge(clip.id, 'right', 9);
  assert.deepEqual(takes(), [[[0, 2, 'audio/b.wav']]]);
  assert.deepEqual(sync()[0].active_gates, [[0.5, 1.5]]);
  assert.ok(state().importMonoBundleJson(JSON.stringify(state().exportMonoBundleJson())).ok);
  state().trimRegionEdge(clip.id, 'left', 4);
  state().trimRegionEdge(clip.id, 'right', 12);
  assert.deepEqual(sync(), original);
  assert.deepEqual(state().regions[0].takeFolder, clip.takeFolder);
  assert.deepEqual(state().regions[0].peaks, clip.peaks);
});

test('a new vocal choice in a trimmed phrase affects just the visible audio after extension', t => {
  begin(t);
  state().trimRegionEdge('comp', 'left', 7);
  state().trimRegionEdge('comp', 'right', 9);
  state().setCompSegmentTake('comp', 's2', 'a');
  state().swipeCompRange('comp', 'b', 1, 1.5);
  assert.ok(state().importMonoBundleJson(JSON.stringify(state().exportMonoBundleJson())).ok);
  state().trimRegionEdge('comp', 'right', 12);
  state().trimRegionEdge('comp', 'left', 4);
  assert.deepEqual(takes(), [[
    [0, 2, 'audio/a.wav'], [2, 3, 'audio/b.wav'], [3, 4, 'audio/a.wav'],
    [4, 4.5, 'audio/b.wav'], [4.5, 5, 'audio/a.wav'], [5, 6, 'audio/b.wav'], [6, 8, 'audio/a.wav'],
  ]]);
  assert.deepEqual(state().regions[0].transients, [0.25, 2, 3.5, 4, 6, 7]);
});

test('silent trimmed audio stays silent until a gated phrase is back inside the clip', t => {
  begin(t, { activeGates: [[3, 6]] });
  state().trimRegionEdge('comp', 'right', 6);
  assert.ok(sync()[0].muted);
  state().trimRegionEdge('comp', 'right', 10);
  assert.equal(sync()[0].muted, false);
  assert.deepEqual(sync()[0].active_gates, [[3, 6]]);
  state().undo();
  assert.deepEqual(sync()[0].active_gates, [[3, 6]]);
});

test('dragging the left edge before WAV sample zero cannot move the performance earlier', t => {
  const clip = begin(t, { startBeat: 4.00625, durationBeats: 8.00125, offsetBeats: 0 });
  state().trimRegionEdge('comp', 'left', 0);
  assert.equal(state().regions[0], clip);
  assert.equal(state().canUndo, false);
  state().trimRegionEdge('comp', 'left', 6.1);
  const [trimmed] = sync();
  assert.equal(trimmed.start_beat + trimmed.duration_beats, clip.startBeat + clip.durationBeats);
  assert.equal(trimmed.offset_beats, trimmed.start_beat - clip.startBeat);
  state().trimRegionEdge('comp', 'left', clip.startBeat);
  assert.equal(state().regions[0].durationBeats, clip.durationBeats);
  assert.equal(state().regions[0].offsetBeats, 0);
});

test('strip silence on a trimmed phrase does not gate the rest of the song when revealed', t => {
  begin(t, { activeGates: undefined, stripSilenceThresholdDb: undefined, takeFolder: undefined,
    peaks: [0.4, 0.8, 0.02, 0.6, 0.7, 0.02, 0.05, 0.3] });
  state().trimRegionEdge('comp', 'left', 6);
  state().trimRegionEdge('comp', 'right', 11);
  state().applyStripSilence('comp', -10);
  assert.deepEqual(sync()[0].active_gates, [[1, 3]]);
  state().trimRegionEdge('comp', 'left', 4);
  state().trimRegionEdge('comp', 'right', 12);
  assert.deepEqual(sync()[0].active_gates, [[0, 2], [3, 5], [7, 8]]);
  assert.deepEqual(state().regions[0].peaks, [0.4, 0.8, 0.008, 0.6, 0.7, 0.008, 0.008, 0.3]);
});

test('restoring fractional WAV ends never overlaps an adjacent take by a few frames', t => {
  const clip = begin(t);
  const preceding = { ...clip, id: 'before', startBeat: 1, durationBeats: 2.9925 };
  const following = { ...clip, id: 'after', startBeat: 12.0075, durationBeats: 1 };
  useDawStore.setState({ regions: [preceding, clip, following] });
  state().trimRegionEdge('comp', 'left', 0);
  state().trimRegionEdge('comp', 'right', 20);
  const [, middle] = sync();
  assert.equal(middle.start_beat, preceding.startBeat + preceding.durationBeats);
  assert.equal(middle.start_beat + middle.duration_beats, following.startBeat);
});
