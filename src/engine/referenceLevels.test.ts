import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_REFERENCE_TRACK } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import { referenceGainDb, withReferenceGain } from './referenceLevels';
import { engineBridge } from './tauriBridge';

const ref = {
  ...DEFAULT_REFERENCE_TRACK, loaded: true, filePath: 'audio/ref.wav', name: 'Reference',
  mixIntegratedLufs: -14, integratedLufs: -56, truePeakDbtp: -30, gainOffsetDb: 42,
};

test('reference matching caps gain, rounds conservatively and attenuates intersample overloads', () => {
  assert.equal(referenceGainDb(ref), 6);
  assert.equal(referenceGainDb({ ...ref, truePeakDbtp: -1.99 }), 0.9);
  assert.equal(referenceGainDb({ ...ref, truePeakDbtp: -6.6 }), 5.6);
  assert.equal(referenceGainDb({ ...ref, truePeakDbtp: 1.39 }), -2.4);
  assert.equal(referenceGainDb({ ...ref, integratedLufs: -9.3 }), -4.7);
  for (let peak = -8; peak <= 3; peak += 0.013) {
    assert.ok(peak + referenceGainDb({ ...ref, truePeakDbtp: peak }) <= -1 + 1e-8);
  }
});

test('bypass is unity and silence, unknown legacy peaks or invalid readings never trigger a boost', () => {
  for (const change of [
    { loaded: false }, { autoLoudnessMatch: false, truePeakDbtp: 4 }, { integratedLufs: -70 },
    { integratedLufs: NaN }, { integratedLufs: -Infinity }, { truePeakDbtp: -96 },
    { truePeakDbtp: undefined }, { truePeakDbtp: NaN }, { truePeakDbtp: -Infinity },
  ]) assert.equal(referenceGainDb({ ...ref, ...change }), 0);
  assert.equal(referenceGainDb({ ...ref, integratedLufs: -10, truePeakDbtp: undefined }), -4);
  assert.equal(withReferenceGain(ref).gainOffsetDb, 6);
  assert.equal(ref.gainOffsetDb, 42);
});

test('open, monitor, bypass, undo and redo never reuse a saved excessive gain', t => {
  const state = useDawStore.getState;
  const messages: { gain: number; auto: boolean }[] = [];
  t.mock.method(engineBridge, 'sendReferenceAB', (_active: boolean, gain: number, auto: boolean) => messages.push({ gain, auto }));
  const song = state().exportMonoBundleJson();
  song.referenceTrack = ref;
  assert.ok(state().importMonoBundleJson(song).ok);
  assert.equal(state().referenceTrack.gainOffsetDb, 6);
  state().toggleReferenceAB();
  assert.deepEqual(messages.at(-1), { gain: 6, auto: true });
  state().toggleReferenceAutoMatch();
  assert.deepEqual(messages.at(-1), { gain: 0, auto: false });
  assert.equal(state().exportMonoBundleJson().referenceTrack.gainOffsetDb, 0);
  state().undo();
  assert.deepEqual(messages.at(-1), { gain: 6, auto: true });
  state().redo();
  assert.deepEqual(messages.at(-1), { gain: 0, auto: false });
  state().clearToast();
});
