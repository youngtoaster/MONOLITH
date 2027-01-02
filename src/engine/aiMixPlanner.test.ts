import assert from 'node:assert/strict';
import test from 'node:test';
import { createStockPlugin } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import { parseAiMixPlan, runBuiltinAiMixPlan } from './aiMixPlanner';
import { DEFAULT_AI_MIX_CONFIG, loadAiMixConfig, saveAiMixConfig } from '../utils/aiMixConfig';
import type { TimelineRegion, Track } from '../types/daw';

function resetAiTestState(t: test.TestContext) {
  useDawStore.setState({
    ...useDawStore.getInitialState(),
    aiMixConfig: {
      ...DEFAULT_AI_MIX_CONFIG,
      enabled: true,
      provider: 'builtin',
      keepOriginalBackupTrack: true,
    },
    aiMixBusy: false,
    aiMixError: null,
    aiMixConnectionStatus: null,
    aiMixByTrack: {},
  }, true);
  t.after(() => {
    saveAiMixConfig(DEFAULT_AI_MIX_CONFIG);
    useDawStore.getState().clearToast();
  });
}

test('parses markdown-fenced AI JSON plans cleanly and clamps DSP limits', () => {
  const raw = [
    '```json',
    JSON.stringify({
      summary: 'Tight modern vocal chain',
      changes: ['HPF @ 95Hz', 'FET compression'],
      faderDb: 42,
      pan: -3,
      clipGainDb: 2.5,
      replaceInserts: true,
      inserts: [
        { kind: 'sculpt-eq', eqBands: [{ id: 1, enabled: true, type: 'hp', freq: 95, gain: 0, q: 0.7 }] },
        { kind: 'non-existent-plugin' },
        { kind: 'glue-comp', params: { circuit: 'FET', thresholdDb: -22, ratio: 4.5 } },
      ],
    }),
    '```',
  ].join('\n');

  const plan = parseAiMixPlan(raw, 'OpenAI');
  assert.equal(plan.faderDb, 6);
  assert.equal(plan.pan, -1);
  assert.equal(plan.clipGainDb, 2.5);
  assert.deepEqual(plan.inserts.map((p) => p.kind), ['sculpt-eq', 'glue-comp']);
  assert.equal(plan.inserts[0].eqBands?.[0].freq, 95);
});

test('builds deterministic vocal/dry/pop plans offline via runBuiltinAiMixPlan', (t) => {
  resetAiTestState(t);
  const tracks = useDawStore.getState().tracks;
  const vocal = tracks.find((tr) => tr.kind === 'audio') ?? tracks[0];

  const dryPlan = runBuiltinAiMixPlan({
    track: vocal,
    regions: [],
    auxTracks: [],
    bpm: 120,
    keyRoot: 'C',
    keyScale: 'Major',
    prompt: 'Clean dry intimate vocal podcast voice',
  });
  assert.equal(dryPlan.inserts.some((p) => p.kind === 'horizon-reverb'), false);
  assert.equal(dryPlan.inserts.some((p) => p.kind === 'glue-comp'), true);

  const punchyPlan = runBuiltinAiMixPlan({
    track: vocal,
    regions: [],
    auxTracks: [],
    bpm: 128,
    keyRoot: 'A',
    keyScale: 'Minor',
    prompt: 'Bright airy pop vocal with hall reverb and delay throw',
  });
  assert.equal(punchyPlan.inserts.some((p) => p.kind === 'air-exciter'), true);
  assert.equal(punchyPlan.inserts.some((p) => p.kind === 'horizon-reverb'), true);
  assert.equal(punchyPlan.inserts.some((p) => p.kind === 'echocraft-delay'), true);
});

test('never leaks API keys into exported .mono project bundles', (t) => {
  resetAiTestState(t);
  const secretKey = 'sk-super-secret-local-key-999';
  useDawStore.getState().updateAiMixConfig({
    enabled: true,
    provider: 'openai',
    apiKey: secretKey,
    model: 'gpt-4o-mini',
  });

  if (typeof localStorage !== 'undefined') {
    const reloaded = loadAiMixConfig();
    assert.equal(reloaded.apiKey, secretKey);
  }

  const bundleJson = JSON.stringify(useDawStore.getState().exportMonoBundleJson('Key Hygiene Check'));
  assert.equal(bundleJson.includes(secretKey), false);
});

test('creates muted (Original) backup track, supports live A/B compare, revisions, audition, and revert', async (t) => {
  resetAiTestState(t);
  const origEq = createStockPlugin('sculpt-eq');
  const track: Track = {
    id: 'trk_vox_ai_test',
    index: 0,
    name: 'Lead Vocal',
    kind: 'audio',
    color: '#38B2C4',
    inputSource: 'In 1',
    outputBusId: 'master',
    faderDb: -3.5,
    pan: 0.1,
    trimDb: 0,
    phaseInvert: false,
    mute: false,
    solo: false,
    soloSafe: false,
    recordArm: true,
    inputMonitor: false,
    groupId: null,
    automationMode: 'Read',
    automationLanes: [],
    showAutomation: false,
    inserts: [origEq],
    sends: [],
    heightPx: 88,
  };
  const clip: TimelineRegion = {
    id: 'reg_vox_1',
    trackId: track.id,
    name: 'Verse Vocal',
    kind: 'audio',
    startBeat: 0,
    durationBeats: 8,
    offsetBeats: 0,
    clipGainDb: -1.5,
    fadeInBeats: 0,
    fadeOutBeats: 0,
    fadeInCurve: 0,
    fadeOutCurve: 0,
    crossfadeOutBeats: 0,
    fadeInMode: 'level',
    fadeOutMode: 'level',
    muted: false,
    color: '#38B2C4',
  };

  useDawStore.setState({
    tracks: [track],
    regions: [clip],
    selectedTrackId: track.id,
    selectedTrackIds: [track.id],
  });

  // Pass 1: initial AI mix
  await useDawStore.getState().runAiTrackMix(track.id, 'Bright airy pop vocal with de-esser and plate reverb');
  const after1 = useDawStore.getState();
  const backup = after1.tracks.find((tr) => tr.name === 'Lead Vocal (Original)');
  assert.ok(backup);
  assert.equal(backup.mute, true);
  assert.equal(backup.recordArm, false);
  assert.equal(after1.regions.some((r) => r.trackId === backup.id), true);
  assert.equal(after1.aiMixByTrack[track.id].revisions.length, 1);
  assert.equal(after1.aiMixByTrack[track.id].activeView, 'ai');
  const updatedTrack1 = after1.tracks.find((tr) => tr.id === track.id)!;
  assert.ok(updatedTrack1.inserts.length > 1);

  // Pass 2: iterative prompt refinement creates Rev 2 without duplicating backup tracks
  await useDawStore.getState().runAiTrackMix(track.id, 'Dry tight podcast voice with zero reverb');
  const after2 = useDawStore.getState();
  assert.equal(after2.tracks.filter((tr) => tr.name.includes('(Original)')).length, 1);
  assert.equal(after2.aiMixByTrack[track.id].revisions.length, 2);
  assert.equal(
    after2.tracks.find((tr) => tr.id === track.id)!.inserts.some((p) => p.kind === 'horizon-reverb'),
    false,
  );

  // Instant A/B Compare: swap back to Original snapshot and then to Rev 1
  useDawStore.getState().setAiMixCompareView(track.id, 'original');
  const cmpOrig = useDawStore.getState();
  assert.equal(cmpOrig.aiMixByTrack[track.id].activeView, 'original');
  assert.equal(cmpOrig.tracks.find((tr) => tr.id === track.id)!.faderDb, -3.5);
  assert.deepEqual(
    cmpOrig.tracks.find((tr) => tr.id === track.id)!.inserts.map((p) => p.id),
    [origEq.id],
  );

  useDawStore.getState().setAiMixCompareView(track.id, 'ai', 0);
  const cmpRev1 = useDawStore.getState();
  assert.equal(cmpRev1.aiMixByTrack[track.id].activeView, 'ai');
  assert.equal(cmpRev1.aiMixByTrack[track.id].activeRevisionIndex, 0);
  assert.equal(
    cmpRev1.tracks.find((tr) => tr.id === track.id)!.inserts.some((p) => p.kind === 'horizon-reverb'),
    true,
  );

  // Audition backup track vs main AI track
  useDawStore.getState().auditionAiBackupTrack(track.id, true);
  const aud = useDawStore.getState();
  assert.equal(aud.tracks.find((tr) => tr.id === track.id)!.mute, true);
  assert.equal(aud.tracks.find((tr) => tr.id === backup.id)!.mute, false);

  // Full revert & cleanup backup track
  useDawStore.getState().revertTrackFromAiMix(track.id, true);
  const reverted = useDawStore.getState();
  assert.equal(reverted.aiMixByTrack[track.id], undefined);
  assert.equal(reverted.tracks.some((tr) => tr.id === backup.id), false);
  assert.equal(reverted.tracks.find((tr) => tr.id === track.id)!.faderDb, -3.5);
  assert.equal(reverted.tracks.find((tr) => tr.id === track.id)!.mute, false);
  assert.deepEqual(
    reverted.tracks.find((tr) => tr.id === track.id)!.inserts.map((p) => p.id),
    [origEq.id],
  );
});
