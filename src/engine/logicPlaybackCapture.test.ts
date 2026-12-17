import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import type { MonoProjectBundle, PluginInstance } from '../types/daw';
import { engineBridge, type MixSessionSyncPayload } from './tauriBridge';

const state = useDawStore.getState;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const gain: PluginInstance = {
  id: 'gain', kind: 'external', name: 'Gain', vendor: 'Fixture', externalFormat: 'CLAP',
  externalUid: 'fixture', externalPath: 'gain.clap', stateChunkB64: 'b3JpZ2luYWw=', params: {},
  mode: 'Stereo', bypass: false, sidechainSourceId: null,
};

async function studio(t: test.TestContext, watch = true) {
  const tracks = createInitialTracks().map(track => ({ ...track, inserts: [] as PluginInstance[] }));
  tracks[0].inserts = [gain];
  tracks[tracks.length - 1].logicProjectData = 'Imported';
  const live = {
    active: false, value: 0.75, chunk: gain.stateChunkB64!, missing: false, fail: false, hold: false,
    captures: 0, snapshots: 0, checks: 0, graphs: [] as MixSessionSyncPayload[],
    writes: [] as MonoProjectBundle[], bounces: [] as MixSessionSyncPayload[],
  };
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  useDawStore.setState({
    ...useDawStore.getInitialState(), tracks, regions: [], currentBundleDir: 'Original.mono',
    currentDocumentRevision: 'opened', projectNamedByUser: true,
    updateInfo: {
      current_version: '1', latest_version: '2', update_available: true,
      release_name: 'MONOLITH', release_notes: '', release_url: '', published_at: '',
      installer_url: 'https://example.invalid/update', installer_name: 'setup.exe', installer_size_bytes: 123,
    },
  }, true);
  engineBridge.bindStateProvider(() => ({ ...state(), bundleDir: state().currentBundleDir, playheadBeats: 0 }));
  const doc = state().exportMonoBundleJson('Second song');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: {
    async invoke(cmd: string, args: {
      slotId: string; payload: MixSessionSyncPayload; projectJson: string; finishEditing: boolean;
      spec: Record<string, unknown>; request: { session: MixSessionSyncPayload };
    }) {
      switch (cmd) {
        case 'sync_daw_session': {
          live.graphs.push(args.payload);
          const slot = args.payload.tracks[0].inserts[0];
          live.active = !!slot && !live.missing;
          if (!live.active) { live.value = -1; live.chunk = ''; }
          else {
            live.value = slot.external?.param_overrides?.[7] ?? 0.75;
            live.chunk = slot.external!.state_chunk_b64;
          }
          return;
        }
        case 'get_external_plugin_params':
          live.checks++;
          assert.equal(live.active, true);
          return { editor_closed: args.finishEditing, parameters: [
            { id: 7, read_only: false, value_normalized: live.value },
          ] };
        case 'capture_logic_plugin':
          live.captures++;
          if (live.hold) await gate;
          if (live.fail) throw new Error('Missing acknowledgment');
          if (!live.active) return null;
          return { ...args.spec, state_chunk_b64: live.chunk, param_overrides: { 7: live.value } };
        case 'snapshot_external_plugin':
          live.snapshots++;
          assert.equal(live.active, true);
          return { ...args.spec, state_chunk_b64: live.chunk, param_overrides: { 7: live.value } };
        case 'export_bounce':
          live.bounces.push(args.request.session);
          return {};
        case 'save_project_bundle':
          live.writes.push(JSON.parse(args.projectJson));
          return { manifest_revision: 'saved' };
      }
    },
  } } });
  t.after(async () => {
    resume();
    await tick();
    state().clearToast();
    engineBridge.beginPluginSession();
    Reflect.deleteProperty(globalThis, 'window');
  });
  await engineBridge.syncSession(true);
  if (watch) await engineBridge.openExternalPluginEditor(gain.id, gain);
  return { live, resume, doc };
}

test('a saved preset survives full / clean / full and dry Save without running a dormant plug-in', async t => {
  const { live } = await studio(t);
  live.value = 0.1875;
  live.chunk = 'c2F2ZWQ=';
  assert.equal(await state().requestSaveProject(), true);
  const history = state().commandHistory;
  const tracks = state().tracks;
  await state().toggleLogicPlayback();
  assert.equal(state().cleanLogicPlayback, true);
  assert.equal(state().hasUnsavedChanges, false);
  assert.equal(state().tracks, tracks);
  assert.equal(state().commandHistory, history);
  assert.equal(live.active, false);
  assert.deepEqual(live.graphs.at(-1)!.tracks[0].inserts, []);
  assert.equal(live.writes.length, 1);
  assert.equal(await state().refreshPluginEdits(), undefined);
  const dry = await state().captureManifestBackup();
  assert.equal(dry.tracks[0].inserts[0].stateChunkB64, 'c2F2ZWQ=');
  assert.equal(dry.tracks[0].inserts[0].externalParams?.[7], 0.1875);
  assert.equal(live.active, false);
  assert.equal(live.snapshots, 1);
  assert.equal(await state().requestSaveProject(), true);
  assert.equal(live.checks, 1);
  assert.equal(live.snapshots, 1);
  assert.equal(live.writes[1].tracks[0].inserts[0].stateChunkB64, 'c2F2ZWQ=');
  assert.equal(live.writes[1].tracks[0].inserts[0].id, gain.id);
  await engineBridge.bounceOffline({
    scope: 'master', format: 'wav-24', dither: 'none', sampleRate: 48000, normalizeLoudness: false,
    targetLufs: -14, ceilingDbtp: -1, outputDir: 'Studio', baseName: 'Mix',
  });
  assert.equal(live.bounces[0].tracks[0].inserts[0].external?.param_overrides[7], 0.1875);
  assert.equal(live.active, false);
  await state().toggleLogicPlayback();
  assert.equal(live.value, 0.1875);
  assert.equal(live.chunk, 'c2F2ZWQ=');
  assert.equal(state().hasUnsavedChanges, false);
});

test('an unsaved native knob marks the dry document dirty without writing it; errors keep the live graph', async t => {
  const { live } = await studio(t);
  live.value = 0.375;
  live.fail = true;
  await state().toggleLogicPlayback();
  assert.equal(live.active, true);
  assert.equal(live.graphs.length, 1);
  assert.equal(state().cleanLogicPlayback, false);
  assert.match(state().toastMessage ?? '', /Full mix kept.*retry.*Gain.*Missing acknowledgment/i);
  live.fail = false;
  await state().toggleLogicPlayback();
  assert.equal(state().hasUnsavedChanges, true);
  assert.equal(live.writes.length, 0);
  assert.equal(state().exportMonoBundleJson().tracks[0].inserts[0].externalParams?.[7], 0.375);
  await state().toggleLogicPlayback();
  assert.equal(live.value, 0.375);
  assert.equal(live.writes.length, 0);
});

test('an unavailable plug-in keeps its stored path and state; clean playback never instantiates it', async t => {
  const { live } = await studio(t, false);
  live.missing = true;
  live.active = false;
  await state().toggleLogicPlayback();
  assert.equal(state().cleanLogicPlayback, true);
  assert.equal(await state().requestSaveProject(), true);
  const copy = live.writes[0].tracks[0].inserts[0];
  assert.equal(copy.stateChunkB64, gain.stateChunkB64);
  assert.equal(copy.externalPath, gain.externalPath);
  assert.equal(live.snapshots + live.checks, 0);
});

test('a held mode switch ignores repeated clicks and cannot update or install another project’s preset', async t => {
  const { live, resume, doc } = await studio(t);
  const install = t.mock.method(engineBridge, 'downloadAndInstallUpdate', async () => {});
  live.hold = true;
  live.value = 0.125;
  const switchMode = state().toggleLogicPlayback();
  await tick();
  assert.equal(live.captures, 1);
  assert.equal(state().logicPlaybackBusy, true);
  await state().toggleLogicPlayback();
  state().toggleRecord();
  state().togglePlay();
  assert.equal(state().isRecording || state().isPlaying, false);
  assert.equal(live.captures, 1);
  await assert.rejects(state().openProjectPath('Late.logicx'), /playback switch/);
  await assert.rejects(state().openProjectPath('Late.flp'), /playback switch/);
  await state().installAvailableUpdate();
  assert.equal(install.mock.callCount(), 0);
  assert.match(state().updateError ?? '', /playback switch/);
  assert.ok(state().importMonoBundleJson(doc).ok);
  resume();
  await switchMode;
  assert.equal(state().projectTitle, 'Second song');
  assert.equal(state().logicPlaybackBusy, false);
  assert.equal(state().exportMonoBundleJson().tracks[0].inserts[0].externalParams, undefined);
  assert.equal(live.graphs.length, 1);
  assert.equal(live.writes.length, 0);
});
