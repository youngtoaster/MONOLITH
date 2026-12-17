import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import { engineBridge } from './tauriBridge';
import { auxFeedbackTrack, auxSidechainFeedbackSources, blockedAuxDestinations, supportsExternalSidechain } from './auxRouting';

const state = useDawStore.getState;

function mixer() {
  const defaults = createInitialTracks();
  const aux = defaults.find(t => t.kind === 'aux')!;
  const lead = defaults.find(t => t.kind === 'audio')!;
  const master = defaults.find(t => t.kind === 'master')!;
  const send = { id: 'send', targetBusId: 'plate', preFader: false, levelDb: -6, enabled: true };
  return [
    { ...lead, id: 'lead', outputBusId: 'group', sends: [] },
    { ...aux, id: 'plate', name: 'Plate', outputBusId: 'master', sends: [] },
    { ...aux, id: 'group', name: 'Group', outputBusId: 'returns', sends: [] },
    { ...aux, id: 'returns', name: 'Returns', outputBusId: 'master', sends: [send] },
    { ...aux, id: 'free', name: 'Free', outputBusId: 'master', sends: [] },
    master,
  ].map((t, index) => ({ ...t, index }));
}

test('feedback guard follows nested outputs and enabled sends but permits independent returns', () => {
  const tracks = mixer();
  const blocked = blockedAuxDestinations(tracks, ['plate']);
  assert.deepEqual(blocked, new Set(['plate', 'returns', 'group']));
  tracks[3].sends[0].enabled = false;
  assert.deepEqual(blockedAuxDestinations(tracks, ['plate']), new Set(['plate']));
  assert.deepEqual(blockedAuxDestinations(tracks, ['lead']), new Set());
});

test('batch routing and send edits cannot create self or indirect feedback', () => {
  const tracks = mixer();
  useDawStore.setState({ tracks, selectedTrackId: 'lead', selectedTrackIds: ['lead', 'plate'] });
  state().updateTrack('lead', { outputBusId: 'group' });
  assert.equal(state().tracks, tracks);
  assert.match(state().toastMessage ?? '', /feedback/);
  state().addSend('plate', 'returns');
  state().addSend('plate', 'plate');
  assert.equal(state().tracks, tracks);
  state().updateTrack('lead', { outputBusId: 'free' });
  assert.equal(state().tracks[0].outputBusId, 'free');
  assert.equal(state().tracks[1].outputBusId, 'free');
  state().undo();
  assert.equal(state().tracks[1].outputBusId, 'master');
  state().clearToast();
});

test('a legacy feedback project stays editable and can retry after bypassing its return send', async t => {
  const tracks = mixer();
  tracks[1].outputBusId = 'group';
  const bundle = state().exportMonoBundleJson('Feedback demo');
  bundle.tracks = tracks;
  bundle.regions = [];
  const feedback = 'Aux feedback at mixer channel 4. Change routing.';
  engineBridge.bindStateProvider(() => ({
    ...state(), bundleDir: state().currentBundleDir, playheadBeats: 0,
  }));
  const calls: string[] = [];
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: {
    invoke: async (cmd: string, args: any) => {
      calls.push(cmd);
      if (cmd === 'sync_daw_session' && args.payload.tracks[3].sends[0].enabled) throw feedback;
      if (cmd === 'workspace_status') return state().workspace;
    },
  } } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); state().clearToast(); });
  await state().openProjectBundle('legacy.mono', bundle);
  assert.equal(state().workspaceModalOpen, false);
  assert.equal(state().sessionAudio?.phase, 'error');
  assert.equal(auxFeedbackTrack(state().tracks, state().sessionAudio?.error)?.id, 'returns');
  assert.equal(auxFeedbackTrack(state().tracks, 'No output device'), undefined);
  assert.equal(calls.includes('confirm_session_audio'), false);
  state().reviewAuxRouting('returns');
  assert.equal(state().selectedTrackId, 'returns');
  assert.equal(state().inspectorOpen, true);
  state().updateSend('returns', 'send', { enabled: false });
  state().updateSend('returns', 'send', { enabled: true });
  assert.equal(state().tracks[3].sends[0].enabled, false);
  assert.equal(state().exportMonoBundleJson().tracks[3].sends[0].levelDb, -6);
  await state().prepareSessionAudio();
  assert.equal(state().sessionAudio, null);
  assert.equal(calls.includes('confirm_session_audio'), true);
  state().updateTrack('plate', { outputBusId: 'master' });
  state().updateSend('returns', 'send', { enabled: true });
  assert.equal(state().tracks[3].sends[0].enabled, true);
});

test('Aux key validation follows enabled audio routes and detector dependencies, not unrelated sends', () => {
  const tracks = mixer();
  const key = { id: 'duck', name: 'GlueComp', kind: 'glue-comp' as const, vendor: 'MONOLITH',
    mode: 'Stereo' as const, bypass: false, params: {}, sidechainSourceId: null };
  const isolated = { ...tracks[4], id: 'key', sends: [] };
  tracks.splice(5, 0, isolated);
  tracks[0].inserts = [key];
  tracks[4].inserts = [{ ...key, id: 'second', sidechainSourceId: 'returns' }];
  tracks[4].outputBusId = 'key';
  assert.deepEqual(auxSidechainFeedbackSources(tracks, 'lead'), new Set(['group', 'returns', 'plate', 'key']));
  tracks[4].inserts[0].bypass = true;
  assert.deepEqual(auxSidechainFeedbackSources(tracks, 'lead'), new Set(['group', 'returns', 'plate']));
  tracks[3].sends[0].enabled = false;
  assert.deepEqual(auxSidechainFeedbackSources(tracks, 'lead'), new Set(['group', 'returns']));
  assert.deepEqual(auxSidechainFeedbackSources(tracks, tracks[6].id), new Set());

  const snapshot = state().tracks;
  try {
    useDawStore.setState({ tracks });
    state().setPluginSidechain('lead', 'duck', 'returns');
    assert.equal(state().tracks[0].inserts[0].sidechainSourceId, null);
    assert.match(state().toastMessage ?? '', /feed its key back/);
    state().setPluginSidechain('lead', 'duck', 'key');
    assert.equal(state().tracks[0].inserts[0].sidechainSourceId, 'key');
  } finally {
    useDawStore.setState({ tracks: snapshot });
    state().clearToast();
  }
});

test('external sidechain eligibility matches stock DSP and keeps unsupported legacy assignments intact', () => {
  const tracks = mixer();
  const proto = { id: 'detector', name: 'Legacy', vendor: 'MONOLITH', mode: 'Stereo' as const,
    bypass: false, params: {}, sidechainSourceId: 'plate' };
  const unsupported = ['multiband-comp', 'de-esser', 'gain'] as const;
  const capable = ['glue-comp', 'level-comp', 'noise-gate', 'vox-level'] as const;
  const snapshot = state().tracks;
  try {
    for (const kind of unsupported) {
      const insert = { ...proto, kind };
      assert.equal(supportsExternalSidechain(insert), false);
      tracks[0].inserts = [insert];
      useDawStore.setState({ tracks });
      state().setPluginSidechain('lead', insert.id, 'free');
      state().setPluginSidechain('lead', insert.id, null);
      assert.equal(state().exportMonoBundleJson().tracks[0].inserts[0].sidechainSourceId, 'plate');
    }
    for (const kind of capable) {
      const insert = { ...proto, kind, sidechainSourceId: null };
      assert.equal(supportsExternalSidechain(insert), true);
      tracks[0].inserts = [insert];
      useDawStore.setState({ tracks });
      state().setPluginSidechain('lead', insert.id, 'free');
      assert.equal(state().tracks[0].inserts[0].sidechainSourceId, 'free');
    }
  } finally {
    useDawStore.setState({ tracks: snapshot });
    state().clearToast();
  }
});
