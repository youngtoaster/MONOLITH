import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import { buildSyncPayload, engineBridge } from './tauriBridge';
import type { TimelineRegion } from '../types/daw';
import { importedAudioWindow, visibleTransients } from './importedAudioWindow';
import { trimAudioContent } from './audioClipEdits';

const state = useDawStore.getState;
const file = {
  title: 'Vocal', wav_relative_path: 'audio/Vocal.wav', peak_relative_path: 'peaks/Vocal.peak',
  duration_seconds: 4, detected_bpm: 120, sample_rate: 48000,
  peaks: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8], transients: [0.0625, 0.25, 0.3125, 0.5, 0.75],
};

test('import converts native onset ratios to beats once, even for a marker in the first beat', async t => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { __TAURI_INTERNALS__: {
      async invoke(command: string) {
        if (command === 'import_local_audio') return file;
      },
    } },
  });
  t.after(() => { state().clearToast(); Reflect.deleteProperty(globalThis, 'window'); });
  useDawStore.setState({
    ...useDawStore.getInitialState(), currentBundleDir: 'Test.mono', tracks: createInitialTracks(), bpm: 120, regions: [],
  }, true);
  await state().importLocalAudioToTrack('trk_vox', 3, ['Vocal.wav']);
  const [clip] = state().regions;
  assert.equal(clip.startBeat, 3);
  assert.deepEqual(clip.transients, [0.5, 2, 2.5, 4, 6]);
  assert.deepEqual(clip.peaks, file.peaks);
  state().trimRegionEdge(clip.id, 'left', 5);
  state().trimRegionEdge(clip.id, 'right', 9);
  assert.ok(state().importMonoBundleJson(JSON.stringify(state().exportMonoBundleJson())).ok);
  const [trimmed] = state().regions;
  assert.deepEqual(trimmed.transients, [0, 0.5, 2]);
  assert.deepEqual(trimmed.peaks, [0.3, 0.4, 0.5, 0.6]);
  const [native] = buildSyncPayload({ ...state(), bundleDir: null, playheadBeats: 0 }).regions;
  assert.deepEqual([native.start_beat, native.offset_beats, native.duration_beats], [5, 2, 4]);
});

function placement(offsetBeats: number, durationBeats: number, asset = file): TimelineRegion {
  return {
    id: 'clip', trackId: 'trk_vox', kind: 'audio', name: 'Imported phrase', color: '#39ace1',
    muted: false, clipGainDb: 0, fadeInBeats: 0, fadeOutBeats: 0, fadeInCurve: 0, fadeOutCurve: 0,
    crossfadeOutBeats: 0, wavPath: asset.wav_relative_path, startBeat: 3, offsetBeats, durationBeats,
    ...importedAudioWindow(asset, 120, offsetBeats, durationBeats),
  };
}

test('different Logic and FL placements show only the chosen source phrase, not the entire file', () => {
  const phrase = placement(2, 4);
  const tail = placement(6, 2);
  assert.deepEqual(phrase.peaks, [0.3, 0.4, 0.5, 0.6]);
  assert.deepEqual(phrase.transients, [0, 0.5, 2]);
  assert.deepEqual(tail.peaks, [0.7, 0.8]);
  assert.deepEqual(tail.transients, [0]);
  assert.equal(phrase.sourceDurationSeconds, 4);
  assert.equal(phrase.trimmedAudio?.windowStartBeat, 2);
  const restored = trimAudioContent(JSON.parse(JSON.stringify(phrase)), -2, 8);
  assert.equal(restored.offsetBeats, 0);
  assert.equal(restored.trimmedAudio, undefined);
  assert.deepEqual(restored.peaks, file.peaks);
  assert.deepEqual(restored.transients, [0.5, 2, 2.5, 4, 6]);
  assert.deepEqual(file.transients, [0.0625, 0.25, 0.3125, 0.5, 0.75]);
});

test('the waveform and arrangement use the same clip-local coordinates for early and legacy markers', () => {
  const audio = placement(0, 8, { ...file, transients: [0.0625, -1, Number.NaN, 2, 1] });
  assert.deepEqual(visibleTransients(audio), [0.5]);
  const legacy = { ...audio, sourceDurationSeconds: undefined, transients: [0.0625, 0.75] };
  assert.deepEqual(visibleTransients(legacy), [0.5, 6]);
  assert.deepEqual(visibleTransients({ ...legacy, sourceBeatId: 'youtube', transients: [0.5] }), [0.5]);
  assert.deepEqual(visibleTransients({ ...legacy, transients: [0.5, 2.5] }), [0.5, 2.5]);
});

test('preview padding never stretches a one-shot, drops an isolated impulse, or repeats the last sample', () => {
  const short = placement(0, 1, { ...file, duration_seconds: 0.25 });
  assert.deepEqual(short.peaks, [0.2, 0.4, 0.6, 0.8, 0, 0, 0, 0]);
  assert.equal(short.transients?.[1], 0.125);
  const click = placement(0, 1, { ...file, duration_seconds: 0.001, peaks: [1, 0, 0, 0] });
  assert.deepEqual(click.peaks, [1, 0, 0, 0]);
  assert.deepEqual(placement(8, 32).peaks, Array(8).fill(0));
  assert.deepEqual(placement(8, 32).transients, []);
});

test('signed waveform for a short sample remains aligned when zooming over its trailing silence', async t => {
  const clip = placement(0, 1, { ...file, duration_seconds: 0.25 });
  const reads: number[][] = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { __TAURI_INTERNALS__: {
      async invoke(command: string, request: { offsetBeats: number; durationBeats: number; buckets: number }) {
        assert.equal(command, 'get_region_waveform');
        const { offsetBeats, durationBeats, buckets } = request;
        reads.push([offsetBeats, durationBeats]);
        // Existing desktop hosts return the entire source for an out-of-range request.
        const available = offsetBeats >= 0.5 ? 0.5 : Math.min(0.5 - offsetBeats, durationBeats);
        return {
          sampleRate: 48000, durationSeconds: available / 2,
          minPeaks: Array(buckets).fill(-0.6), maxPeaks: Array(buckets).fill(0.5), rmsPeaks: Array(buckets).fill(0.4),
        };
      },
    } },
  });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  for (const [from, to] of [[0, 1], [0.25, 0.75]]) {
    const detail = await engineBridge.getRegionWaveform(clip, 120, null, 64, from, to);
    assert.equal(detail.durationSeconds, (to - from) / 2);
    assert.deepEqual(detail.maxPeaks, [...Array(32).fill(0.5), ...Array(32).fill(0)]);
    assert.deepEqual(detail.minPeaks, [...Array(32).fill(-0.6), ...Array(32).fill(0)]);
    assert.deepEqual(detail.rmsPeaks, [...Array(32).fill(0.4), ...Array(32).fill(0)]);
  }
  const tail = await engineBridge.getRegionWaveform(clip, 120, null, 64, 0.5, 1);
  assert.deepEqual(tail.maxPeaks, Array(64).fill(0));
  assert.deepEqual(reads, [[0, 1], [0.25, 0.5]]);
  const tiny = await engineBridge.getRegionWaveform(clip, 120, null, 64, 0, 0.005);
  assert.equal(tiny.durationSeconds, 0.0025);
  assert.deepEqual(tiny.maxPeaks, Array(64).fill(0.5));
  assert.deepEqual(reads.at(-1), [0, 0.02]);
});

test('strip silence gates only the placed phrase and preserves the rest of the file on extension', t => {
  const clip = placement(2, 4, { ...file, peaks: [1, 1, 0, 0.8, 0, 0, 1, 1] });
  useDawStore.setState({
    ...useDawStore.getInitialState(), tracks: createInitialTracks(), bpm: 120, regions: [clip],
  }, true);
  t.after(() => { state().stop(); state().clearToast(); });
  state().applyStripSilence(clip.id, -12);
  const [native] = buildSyncPayload({ ...state(), bundleDir: null, playheadBeats: 0 }).regions;
  assert.deepEqual(native.active_gates, [[1, 2]]);
  assert.equal(native.offset_beats, 2);
  const restored = trimAudioContent(state().regions[0], -2, 8);
  assert.deepEqual(restored.activeGates, [[0, 2], [3, 4], [6, 8]]);
});
