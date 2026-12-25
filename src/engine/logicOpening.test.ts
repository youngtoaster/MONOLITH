import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialRegions, createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import { engineBridge } from './tauriBridge';

const state = useDawStore.getState;
engineBridge.bindStateProvider(() => ({
  ...state(), bundleDir: state().currentBundleDir, playheadBeats: 0,
}));

function pendingSync() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function desktop(t: test.TestContext, invoke: (command: string, args: any) => Promise<unknown>) {
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { __TAURI_INTERNALS__: { invoke } },
  });
  t.after(() => { Reflect.deleteProperty(globalThis, "window"); });
}

test('Logic opens saved tracks without reloading the file or waiting for workspace discovery', { timeout: 2000 }, async t => {
  const calls: string[] = [];
  desktop(t, async (cmd, args) => {
    calls.push(cmd);
    if (cmd === 'workspace_status') return new Promise(() => {});
    if (cmd === 'sync_daw_session') assert.equal(args.payload.bundle_dir, 'demo.mono');
  });
  const bundle = state().exportMonoBundleJson('Logic demo');
  bundle.session.timeSigNum = 0;
  bundle.session.timeSigDen = 0;
  bundle.session.playheadBeat = 12;
  await state().openProjectBundle('demo.mono', bundle);
  assert.equal(calls.includes('load_project_bundle'), false);
  assert.equal(calls.filter(cmd => cmd === 'sync_daw_session').length, 1);
  assert.equal(state().timeSigNum, 4);
  assert.ok(Number.isFinite(state().totalBars));
  assert.equal(engineBridge.getLatestFrame().playheadBeats, 12);
  assert.equal(state().hasUnsavedChanges, false);
  assert.match(state().toastMessage ?? '', /^Audio ready/);
  assert.ok(calls.indexOf('confirm_session_audio') > calls.indexOf('sync_daw_session'));
});

test('a stalled audio build releases the dialog and reports late failures', {timeout: 8000}, async t => {
  const pending = pendingSync();
  desktop(t, async cmd => {
    if (cmd === 'sync_daw_session') return pending.promise;
    if (cmd === 'workspace_status') return state().workspace;
  });
  await state().openProjectBundle('slow.mono', state().exportMonoBundleJson());
  assert.equal(state().workspaceModalOpen, false);
  assert.equal(state().sessionAudio?.phase, 'preparing');
  state().clearToast();
  assert.equal(state().sessionAudio?.phase, 'preparing');
  pending.reject(new Error('test audio error'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state().sessionAudio?.phase, 'error');
  assert.match(state().sessionAudio?.error ?? '', /test audio error/);
});

test('edits during native loading queue only the newest graph', async t => {
  const pending = pendingSync();
  const builds: number[] = [];
  desktop(t, async (cmd, args) => {
    if (cmd !== 'sync_daw_session') return;
    builds.push(args.payload.bpm);
    if (builds.length === 1) return pending.promise;
  });
  useDawStore.setState({bpm: 110});
  const first = engineBridge.syncSession(true);
  await new Promise(resolve => setImmediate(resolve));
  useDawStore.setState({bpm: 120});
  const second = engineBridge.syncSession(true);
  useDawStore.setState({bpm: 130});
  const third = engineBridge.syncSession(true);
  assert.deepEqual(builds, [110]);
  pending.resolve();
  await Promise.all([first, second, third]);
  assert.deepEqual(builds, [110, 130]);
});

test('audio stays pending through output confirmation and supports retry without reopening', async t => {
  const confirmation = pendingSync();
  let attempt = 0;
  desktop(t, async cmd => {
    if (cmd === 'confirm_session_audio' && !attempt++) return confirmation.promise;
    if (cmd === 'workspace_status') return state().workspace;
  });
  const opening = state().openProjectBundle('check.mono', state().exportMonoBundleJson());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state().sessionAudio?.phase, 'checking');
  assert.equal(state().toastMessage, null);
  confirmation.reject(new Error('No device'));
  await opening;
  assert.match(state().sessionAudio?.error ?? '', /No device/);
  await state().prepareSessionAudio();
  assert.equal(state().sessionAudio, null);
  assert.match(state().toastMessage ?? '', /^Audio ready/);
});

test('late output confirmation cannot overwrite a new session', async t => {
  const confirmation = pendingSync();
  desktop(t, async cmd => {
    if (cmd === 'confirm_session_audio') return confirmation.promise;
    if (cmd === 'workspace_status') return state().workspace;
  });
  const opening = state().openProjectBundle('old.mono', state().exportMonoBundleJson());
  await new Promise(resolve => setImmediate(resolve));
  state().importMonoBundleJson(JSON.stringify(state().exportMonoBundleJson('Other project')));
  confirmation.resolve();
  await opening;
  assert.equal(state().sessionAudio, null);
  assert.equal(state().toastMessage, null);
});

test('Logic opens clean, plays without a second graph build and restores full assignments on request', async t => {
  const builds: any[] = [];
  const transport: string[] = [];
  desktop(t, async (cmd, args) => {
    if (cmd === 'sync_daw_session') builds.push(args.payload);
    if (cmd === 'transport_command') transport.push(args.action);
    if (cmd === 'workspace_status') return state().workspace;
  });
  useDawStore.setState({ tracks: createInitialTracks(), regions: createInitialRegions() });
  const bundle = state().exportMonoBundleJson('Imported Logic');
  bundle.tracks.find(track => track.kind === 'master')!.logicProjectData = 'original';
  bundle.regions[0].clipGainDb = 12;
  const original = JSON.stringify(bundle);
  await state().openProjectBundle('logic.mono', bundle);
  assert.equal(builds[0].logic_monitor, true);
  assert.equal(builds[0].regions[0].clip_gain_db, 0);
  for (const track of builds[0].tracks) {
    assert.equal(track.inserts.length, 0);
    assert.equal(track.sends.length, 0);
    assert.equal(track.output_bus_index, null);
    assert.equal(track.automation_enabled, false);
  }
  state().togglePlay();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(transport.at(-1), 'play');
  assert.equal(builds.length, 1);
  state().toggleLogicPlayback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state().isPlaying, false);
  assert.equal(builds[1].regions[0].clip_gain_db, 12);
  assert.ok(builds[1].tracks.some((track: any) => track.inserts.length));
  assert.equal(JSON.stringify(bundle), original);
});

test('clean playback isolates duplicate legacy inserts and retains edits after closing the editor', async t => {
  const { createInitialTracks, createStockPlugin } = await import('../data/defaultSession');
  let tracks: any[] = [];
  desktop(t, async (cmd, args) => {
    if (cmd === 'sync_daw_session') tracks = args.payload.tracks;
    if (cmd === 'workspace_status') return state().workspace;
  });
  const bundle = state().exportMonoBundleJson('Logic vocals');
  const initial = createInitialTracks();
  const audio = initial.find(track => track.kind === 'audio')!;
  const master = initial.find(track => track.kind === 'master')!;
  bundle.tracks = [
    ...['Lead', 'Backing'].map((name, index) => ({
      ...audio, id: name, index, name, outputBusId: master.id,
      inserts: [createStockPlugin('gain', 'legacy')],
    })),
    { ...master, index: 2, logicProjectData: 'original' },
  ];
  bundle.regions = [];
  await state().openProjectBundle('vocals.mono', bundle);
  const [lead, backing] = state().tracks.map(track => track.inserts[0].id);
  assert.notEqual(lead, backing);
  assert.equal(bundle.tracks[1].inserts[0].id, 'legacy');
  state().openPluginWindow('Backing', backing);
  assert.equal(state().selectedTrackId, 'Backing');
  state().setPluginParam('Backing', backing, 'gainDb', -10);
  state().closePluginWindow(backing);
  await engineBridge.syncSession(true);
  assert.deepEqual(tracks.map(track => track.inserts.length), [0, 1, 0]);
  assert.equal(tracks[1].inserts[0].params.gainDb, -10);
  state().openPluginWindow('Lead', lead);
  state().openPluginWindow('Backing', backing);
  assert.deepEqual(state().openPluginWindows.at(-1), {trackId: 'Backing', pluginId: backing});
  state().togglePluginBypass('Backing', backing);
  await engineBridge.syncSession(true);
  assert.equal(tracks[0].inserts[0].params.gainDb, 0);
  assert.equal(tracks[1].inserts[0].bypass, true);
  await state().openProjectBundle('vocals.mono', bundle);
  assert.equal(state().openPluginWindows.length, 0);
  assert.equal(state().monitoredInserts.size, 0);
});
