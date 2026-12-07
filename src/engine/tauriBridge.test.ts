import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_AUDIO_SETTINGS,
  DEFAULT_EXTERNAL_PLUGINS,
  DEFAULT_REFERENCE_TRACK,
  DEFAULT_SOURCE_BEATS,
  createInitialRegions,
  createInitialTracks,
} from '../data/defaultSession.ts';
import { buildSyncPayload } from './tauriBridge.ts';

test('default session has zero fabricated audio files, fake plugins, or fake YouTube beats', () => {
  assert.equal(DEFAULT_SOURCE_BEATS.length, 0);
  assert.equal(DEFAULT_EXTERNAL_PLUGINS.length, 0);
  assert.equal(DEFAULT_REFERENCE_TRACK.loaded, false);
  assert.equal(DEFAULT_REFERENCE_TRACK.filePath, '');
  assert.equal(DEFAULT_AUDIO_SETTINGS.driver, 'WASAPI');
  assert.deepEqual(DEFAULT_AUDIO_SETTINGS.midiInputs, []);

  const tracks = createInitialTracks();
  const regions = createInitialRegions();
  assert.ok(tracks.some((t) => t.kind === 'master'));
  assert.ok(tracks.some((t) => t.kind === 'midi' && t.synthPatch === 'studio-kit'));
  assert.ok(regions.length >= 3);
  for (const r of regions) {
    assert.equal(r.wavPath, undefined, 'starter memory session must not hardcode missing wav paths');
  }
});

test('buildSyncPayload serializes tracks, EQ bands, active gates, and reference mix cleanly for Rust', () => {
  const tracks = createInitialTracks();
  const regions = createInitialRegions();
  regions.push({
    id: 'reg_test_audio',
    trackId: 'trk_vox',
    name: 'Vocal Pass',
    kind: 'audio',
    startBeat: 4,
    durationBeats: 8,
    offsetBeats: 0,
    clipGainDb: -1.5,
    fadeInBeats: 0.1,
    fadeOutBeats: 0.2,
    fadeInCurve: 0,
    fadeOutCurve: 0,
    crossfadeOutBeats: 0,
    color: '#38B2C4',
    muted: false,
    wavPath: 'audio/vox_pass.wav',
    activeGates: [[4.5, 7.5]],
  });

  const payload = buildSyncPayload({
    bundleDir: 'C:/Users/Test/Documents/Monolith Projects/Projects/Demo.mono',
    bpm: 138,
    timeSigNum: 4,
    isPlaying: true,
    isRecording: false,
    playheadBeats: 2,
    loopEnabled: true,
    loopStartBeat: 0,
    loopEndBeat: 16,
    metronomeEnabled: true,
    lowLatencyMode: false,
    monoCheck: false,
    tracks,
    regions,
    referenceTrack: {
      loaded: true,
      name: 'RefMix.wav',
      filePath: 'audio/ref_mix.wav',
      integratedLufs: -11.0,
      mixIntegratedLufs: -14.0,
      autoLoudnessMatch: true,
      activeB: true,
      gainOffsetDb: -3.0,
    },
  });

  assert.equal(payload.bpm, 138);
  assert.equal(payload.tracks.length, tracks.length);
  const voxTrack = payload.tracks.find((t) => t.id === 'trk_vox');
  assert.ok(voxTrack);
  assert.equal(voxTrack.inserts[0].eq_bands.length, 8);
  const voxReg = payload.regions.find((r) => r.id === 'reg_test_audio');
  assert.ok(voxReg);
  assert.deepEqual(voxReg.active_gates, [[4.5, 7.5]]);
  assert.ok(payload.reference);
  assert.equal(payload.reference.wav_path, 'audio/ref_mix.wav');
  assert.equal(payload.reference.active_b, true);
});

test('buildSyncPayload maps master outputBusId to null while keeping aux bus routing', () => {
  const tracks = createInitialTracks();
  const auxIdx = tracks.findIndex((t) => t.id === 'aux_fx');
  assert.ok(auxIdx >= 0);

  // Route Lead Vocal track through FX Space Bus aux instead of direct master
  const vox = tracks.find((t) => t.id === 'trk_vox');
  assert.ok(vox);
  vox.outputBusId = 'aux_fx';

  const payload = buildSyncPayload({
    bundleDir: null,
    bpm: 120,
    timeSigNum: 4,
    isPlaying: false,
    isRecording: false,
    playheadBeats: 0,
    loopEnabled: false,
    loopStartBeat: 0,
    loopEndBeat: 16,
    metronomeEnabled: false,
    lowLatencyMode: false,
    monoCheck: false,
    tracks,
    regions: [],
    referenceTrack: DEFAULT_REFERENCE_TRACK,
  });

  const drumsSync = payload.tracks.find((t) => t.id === 'trk_drums');
  const voxSync = payload.tracks.find((t) => t.id === 'trk_vox');
  const masterSync = payload.tracks.find((t) => t.id === 'master');
  assert.equal(drumsSync?.output_bus_index, null);
  assert.equal(voxSync?.output_bus_index, auxIdx);
  assert.equal(masterSync?.output_bus_index, null);
});

test('buildSyncPayload serializes external VST3/CLAP inserts with uid, format, chunk, and params', () => {
  const tracks = createInitialTracks();
  const vox = tracks.find((t) => t.id === 'trk_vox');
  assert.ok(vox);
  vox.inserts.push({
    id: 'ext_waves_cla2a',
    kind: 'external',
    name: 'CLA-2A Stereo',
    vendor: 'Waves',
    externalUid: '5254535652566153746C617320726576',
    externalFormat: 'VST3',
    externalPath: 'C:\\Program Files\\Common Files\\VST3\\WaveShell1-VST3 17.2_x64.vst3',
    sandboxed: false,
    stateChunkB64: 'QUJDRA==',
    externalParams: { 1: 0.65 },
    bypass: false,
    mode: 'Stereo',
    sidechainSourceId: null,
    params: { mixPct: 100, outputDb: 0 },
  });

  const payload = buildSyncPayload({
    bundleDir: null,
    bpm: 120,
    timeSigNum: 4,
    isPlaying: false,
    isRecording: false,
    playheadBeats: 0,
    loopEnabled: false,
    loopStartBeat: 0,
    loopEndBeat: 16,
    metronomeEnabled: false,
    lowLatencyMode: false,
    monoCheck: false,
    tracks,
    regions: [],
    referenceTrack: DEFAULT_REFERENCE_TRACK,
  });

  const voxPayload = payload.tracks.find((t) => t.id === 'trk_vox');
  assert.ok(voxPayload);
  const extSlot = voxPayload.inserts.find((ins) => ins.id === 'ext_waves_cla2a') as {
    kind: string;
    external?: {
      uid: string;
      path: string;
      format: string;
      name: string;
      state_chunk_b64: string;
      param_overrides: Record<number, number>;
    };
  };
  assert.ok(extSlot);
  assert.equal(extSlot.kind, 'external');
  assert.equal(extSlot.external?.uid, '5254535652566153746C617320726576');
  assert.equal(extSlot.external?.format, 'Vst3');
  assert.equal(extSlot.external?.state_chunk_b64, 'QUJDRA==');
  assert.equal(extSlot.external?.param_overrides[1], 0.65);
});
