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

async function studio(t: test.TestContext, watch = true, initial = gain) {
  const tracks = createInitialTracks().map(track => ({ ...track, inserts: [] as PluginInstance[] }));
  tracks[0].inserts = [initial];
  tracks[tracks.length - 1].logicProjectData = 'Imported';
  const live = {
    active: false, value: 0.75, chunk: gain.stateChunkB64!, missing: false, fail: false, hold: false,
    opens: 0, uncertain: false,
    lostControls: false, captures: 0, snapshots: 0, checks: 0, graphs: [] as MixSessionSyncPayload[],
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
      slotId: string; payload: MixSessionSyncPayload; projectJson: string; finishEditing: boolean; probePath?: string;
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
        case 'open_external_plugin_editor':
          live.opens++;
          if (live.uncertain) throw new Error('Timed out opening editor');
          return;
        case 'get_external_plugin_params':
          live.checks++;
          if (!live.active && live.missing && !args.finishEditing && args.probePath === gain.externalPath) {
            assert.equal(args.spec, null);
            if (live.uncertain) throw new Error('Worker disconnected');
            return { missing_plugin: true };
          }
          assert.equal(live.active, true);
          return { editor_closed: args.finishEditing, parameters: [
            { id: 7, read_only: false, value_normalized: live.value },
          ] };
        case 'capture_logic_plugin':
          live.captures++;
          if (live.hold) await gate;
          if (live.fail) throw new Error('Missing acknowledgment');
          if (!live.active) return null;
          return { ...args.spec, state_chunk_b64: live.chunk, param_overrides: live.lostControls ? {} : { 7: live.value } };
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

test('native Remove keeps the last heard preset in history, not the initial import or the previous save', async t => {
  const { live } = await studio(t);
  const source = state().tracks[0];
  live.value = 0.1875;
  live.chunk = 'c2F2ZWQ=';
  assert.equal(await state().requestSaveProject(), true);
  live.value = 0.3125;
  live.chunk = 'bmV3';
  await state().removePlugin(source.id, gain.id);
  await tick();
  assert.equal(live.active, false);
  assert.equal(live.captures, 1);
  assert.deepEqual(state().tracks[0].inserts, []);
  const entry = state().commandHistory.past.at(-1);
  assert.ok(entry?.kind === 'session');
  assert.equal(entry.before.tracks[0].inserts[0].stateChunkB64, 'bmV3');
  assert.equal(entry.before.tracks[0].inserts[0].externalParams?.[7], 0.3125);
  assert.equal(source.inserts[0].stateChunkB64, gain.stateChunkB64);
  assert.equal(state().refreshPluginEdits(), undefined);
  state().undo();
  await tick();
  assert.equal(live.value, 0.3125);
  assert.equal(live.chunk, 'bmV3');
  assert.equal(live.writes.length, 1);
  assert.equal(live.writes[0].tracks[0].inserts[0].stateChunkB64, 'c2F2ZWQ=');

  // A native gesture does not clear the existing redo stack.
  live.value = 0.4375;
  live.chunk = 'bGF0ZXI=';
  await state().redo();
  await tick();
  assert.equal(live.active, false);
  assert.equal(live.captures, 2);
  state().undo();
  await tick();
  assert.equal(live.value, 0.4375);
  assert.equal(live.chunk, 'bGF0ZXI=');
  assert.equal(await state().requestSaveProject(), true);
  assert.equal(live.writes[1].tracks[0].inserts[0].externalParams?.[7], 0.4375);
});

test('Redo and history jumps refresh the removal boundary without rewriting neighboring lyrics', async t => {
  const { live } = await studio(t);
  state().setLyrics('Before');
  const original = state().tracks[0];
  live.value = 0.3125;
  await state().removePlugin(original.id, gain.id);
  await tick();
  state().setLyrics('After');
  assert.equal(state().commandHistory.past.length, 3);
  state().jumpHistoryTo(0);
  await tick();
  assert.equal(live.value, 0.3125);
  live.value = 0.4375;
  live.fail = true;
  const prior = state().commandHistory;
  await state().jumpHistoryTo(3);
  assert.equal(state().commandHistory, prior);
  assert.equal(live.active, true);
  live.fail = false;
  await state().jumpHistoryTo(3);
  await tick();
  assert.equal(live.active, false);
  assert.equal(state().notebook.lyrics, 'After');
  state().jumpHistoryTo(1);
  await tick();
  assert.equal(live.value, 0.4375);
  assert.equal(state().notebook.lyrics, 'Before');
  assert.equal(live.writes.length, 0);
});

test('a failed capture leaves the insert and undo stack untouched, and a retry can remove it', async t => {
  const { live } = await studio(t);
  const before = state();
  live.fail = true;
  await state().removePlugin(before.tracks[0].id, gain.id);
  assert.equal(state().tracks, before.tracks);
  assert.equal(state().commandHistory, before.commandHistory);
  assert.match(state().toastMessage!, /Insert kept.*Missing acknowledgment/);
  assert.equal(live.active, true);
  assert.equal(live.graphs.length, 1);
  live.fail = false;
  await state().removePlugin(before.tracks[0].id, gain.id);
  await tick();
  assert.equal(live.active, false);
  assert.equal(state().commandHistory.past.length, 1);
});

for (const action of ['new lyrics', 'replace project'] as const) {
  test('late Remove cannot target a changed session: ' + action, async t => {
    const { live, resume, doc } = await studio(t);
    const source = state().tracks[0];
    live.hold = true;
    live.value = 0.3125;
    const removing = state().removePlugin(source.id, gain.id);
    await tick();
    assert.equal(live.captures, 1);
    await state().removePlugin(source.id, gain.id);
    assert.equal(live.captures, 1);
    if (action === 'new lyrics') state().setLyrics('Newer edit');
    else assert.ok(state().importMonoBundleJson(doc).ok);
    const current = state();
    resume();
    await removing;
    await tick();
    assert.equal(state().tracks, current.tracks);
    assert.equal(state().commandHistory, current.commandHistory);
    assert.equal(state().tracks[0].inserts[0].id, gain.id);
    assert.equal(state().tracks[0].inserts[0].stateChunkB64, gain.stateChunkB64);
    assert.equal(live.writes.length, 0);
  });
}

test('removing a dormant Logic insert records its recalled settings without restarting it', async t => {
  const { live } = await studio(t);
  live.value = 0.3125;
  live.chunk = 'bmV3';
  await state().toggleLogicPlayback();
  assert.equal(live.active, false);
  await state().removePlugin(state().tracks[0].id, gain.id);
  await tick();
  state().undo();
  await tick();
  assert.equal(live.active, false);
  assert.equal(state().tracks[0].inserts[0].stateChunkB64, 'bmV3');
  await state().toggleLogicPlayback();
  assert.equal(live.value, 0.3125);
  assert.equal(live.chunk, 'bmV3');
  assert.equal(live.writes.length, 0);
});

test('Remove refuses an empty result after verifying a controls-only processor, then retries safely', async t => {
  const { live } = await studio(t, false, { ...gain, stateChunkB64: '' });
  live.value = 0.3125;
  live.chunk = '';
  assert.equal(await state().requestSaveProject(), true);
  const before = state();
  live.lostControls = true;
  await state().removePlugin(before.tracks[0].id, gain.id);
  assert.equal(state().tracks, before.tracks);
  assert.equal(state().commandHistory, before.commandHistory);
  assert.match(state().toastMessage!, /Insert kept.*verify/);
  live.lostControls = false;
  await state().removePlugin(before.tracks[0].id, gain.id);
  await tick();
  state().undo();
  await tick();
  assert.equal(live.value, 0.3125);
  assert.equal(live.chunk, '');
});

test('confirmed absence before Open leaves a missing effect removable, with its exact saved preset on Undo', async t => {
  const saved = { ...gain, externalParams: { 7: 0.3125 } };
  const { live } = await studio(t, false, saved);
  live.active = false;
  live.missing = true;
  await assert.rejects(engineBridge.openExternalPluginEditor(gain.id, saved), /file not found/);
  assert.equal(live.opens, 0);
  assert.equal(state().refreshPluginEdits(), undefined);
  await state().removePlugin(state().tracks[0].id, gain.id);
  await tick();
  assert.equal(state().tracks[0].inserts.length, 0);
  state().undo();
  await tick();
  assert.deepEqual(state().tracks[0].inserts[0], saved);
  assert.equal(live.captures, 1);
  assert.equal(live.writes.length, 0);
});

test('ambiguous Open failure does not turn a later null capture into permission to remove', async t => {
  const { live } = await studio(t, false);
  live.active = false;
  live.uncertain = live.missing = true;
  await assert.rejects(engineBridge.openExternalPluginEditor(gain.id, gain), /Timed out/);
  assert.equal(live.opens, 1);
  const before = state();
  await state().removePlugin(before.tracks[0].id, gain.id);
  assert.equal(state().tracks, before.tracks);
  assert.equal(state().commandHistory, before.commandHistory);
  assert.match(state().toastMessage!, /Insert kept.*verify/);
  assert.equal(live.writes.length, 0);
});

for (const jump of [false, true]) test(
  'Clean keeps the restored preset across an older fader ' + (jump ? 'history jump' : 'Undo'),
  async t => {
    const { live, doc } = await studio(t);
    const [voice, other] = state().tracks;
    state().setTrackFaderLinked(other.id, -11);
    await tick();
    live.value = 0.3125;
    live.chunk = 'bmV3';
    await state().toggleLogicPlayback();
    await state().removePlugin(voice.id, gain.id);
    await tick();
    assert.equal(state().tracks[0].inserts.length, 0);
    if (jump) await state().jumpHistoryTo(0);
    else {
      await state().undo();
      assert.equal(await state().requestSaveProject(), true);
      assert.equal(live.writes.at(-1)!.tracks[0].inserts[0].stateChunkB64, 'bmV3');
      await state().undo();
    }
    await tick();
    assert.equal(state().tracks[1].faderDb, other.faderDb);
    assert.equal(await state().requestSaveProject(), true);
    const saved = live.writes.at(-1)!.tracks[0].inserts[0];
    assert.equal(saved.stateChunkB64, 'bmV3');
    assert.equal(saved.externalParams?.[7], 0.3125);
    assert.equal(live.active, false);
    assert.equal(live.snapshots, 0);
    const older = state().commandHistory.future[0];
    assert.ok(older.kind === 'session');
    assert.equal(older.before.tracks[0].inserts[0].stateChunkB64, gain.stateChunkB64);
    await state().redo();
    assert.equal(state().tracks[0].inserts[0].stateChunkB64, 'bmV3');
    await state().redo();
    await tick();
    assert.equal(state().tracks[0].inserts.length, 0);
    await state().jumpHistoryTo(0);
    assert.equal(live.active, false);
    await state().toggleLogicPlayback();
    assert.equal(live.value, 0.3125);
    assert.equal(live.chunk, 'bmV3');
    assert.ok(state().importMonoBundleJson(doc).ok);
    assert.equal(state().exportMonoBundleJson().tracks[0].inserts[0].stateChunkB64, gain.stateChunkB64);
    assert.equal(state().commandHistory.past.length, 0);
  },
);

for (const change of ['chunk', 'controls', 'identity']) test(
  'Clean Undo still honors an intentional plug-in change: ' + change,
  async t => {
    const initial = { ...gain, externalParams: { 7: 0.125 } };
    const { live } = await studio(t, false, initial);
    const voice = state().tracks[0];
    const replacement = { ...initial };
    if (change === 'chunk') replacement.stateChunkB64 = 'ZWRpdA==';
    if (change === 'controls') replacement.externalParams = { 7: 0.5 };
    if (change === 'identity') replacement.externalUid = 'another';
    state().updateTrack(voice.id, { inserts: [replacement] });
    state().setTrackFaderLinked(voice.id, -9);
    await tick();
    live.value = 0.3125;
    live.chunk = 'bmV3';
    await state().toggleLogicPlayback();
    await state().removePlugin(voice.id, gain.id);
    await tick();
    await state().jumpHistoryTo(1);
    const restored = state().tracks[0].inserts[0];
    assert.equal(restored.stateChunkB64, 'bmV3');
    assert.equal(restored.externalParams?.[7], 0.3125);
    await state().undo();
    await tick();
    assert.deepEqual(state().tracks[0].inserts[0], initial);
    assert.equal(await state().requestSaveProject(), true);
    assert.deepEqual(live.writes.at(-1)!.tracks[0].inserts[0], initial);
    assert.equal(live.active, false);
    assert.equal(live.snapshots, 0);
  },
);
