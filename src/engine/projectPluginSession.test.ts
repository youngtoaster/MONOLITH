import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import type { MonoProjectBundle, PluginInstance } from '../types/daw';
import { engineBridge } from './tauriBridge';

type FixturePayload = { tracks: { inserts: { id: string; external: { state_chunk_b64: string } }[] }[] };

const state = useDawStore.getState;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const original = 'Studio/Projects/Original.mono';
const copy = 'Studio/Projects/Copy.mono';
const gain: PluginInstance = {
  id: 'gain', kind: 'external', name: 'Gain', vendor: 'Fixture', externalFormat: 'CLAP',
  externalUid: 'fixture', externalPath: 'gain.clap', stateChunkB64: 'c2F2ZWQ=', params: {},
  mode: 'Stereo', bypass: false, sidechainSourceId: null,
};
const bounce = () => engineBridge.bounceOffline({
  scope: 'master', format: 'wav-24', dither: 'none', sampleRate: 48000, normalizeLoudness: false,
  targetLufs: -14, ceilingDbtp: -1, outputDir: 'Studio', baseName: 'Mix',
});

function studio(t: test.TestContext, delay = '') {
  const graphs: string[] = [];
  const requests: [string, string][] = [];
  const writes: MonoProjectBundle[] = [];
  const hosts = new Map<string, string>();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tracks = createInitialTracks();
  tracks[0] = { ...tracks[0], inserts: [gain] };
  useDawStore.setState({
    ...useDawStore.getInitialState(), tracks, regions: [], currentBundleDir: original,
    currentDocumentRevision: 'opened', projectNamedByUser: true,
  }, true);
  const doc = state().exportMonoBundleJson('Session');
  engineBridge.bindStateProvider(() => ({ ...state(), bundleDir: state().currentBundleDir, playheadBeats: 0 }));
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: {
    async invoke(cmd: string, args: {
      slotId: string; payload: FixturePayload; projectJson: string; bundleDir: string;
      request: { session: FixturePayload };
    }) {
      if (args?.slotId) requests.push([cmd, args.slotId]);
      if (cmd === delay) await gate;
      switch (cmd) {
        case 'sync_daw_session': {
          const slot = args.payload.tracks[0].inserts[0];
          // As in the native registry: an unchanged key reuses the live
          // host, not the saved preset, until a replacement graph arrives.
          const chunk = hosts.get(slot.id) ?? slot.external.state_chunk_b64;
          hosts.clear();
          hosts.set(slot.id, chunk);
          graphs.push(slot.id);
          return;
        }
        case 'snapshot_external_plugin': return { state_chunk_b64: hosts.get(args.slotId), param_overrides: {} };
        case 'get_external_plugin_params': return [];
        case 'get_external_plugin_state': return 'b2xk';
        case 'export_bounce': requests.push([cmd, args.request.session.tracks[0].inserts[0].id]); return {};
        case 'workspace_save_project_as':
        case 'save_project_bundle':
          writes.push(JSON.parse(args.projectJson));
          return { bundle_dir: copy, project_json: args.projectJson, manifest_revision: 'saved' };
        case 'load_project_bundle':
          return { bundle_dir: args.bundleDir, project_json: JSON.stringify(doc), manifest_revision: 'opened' };
        case 'confirm_project_action': return false;
      }
    },
  } } });
  t.after(async () => {
    release();
    await tick();
    state().clearToast();
    Reflect.deleteProperty(globalThis, 'window');
  });
  return { graphs, requests, writes, hosts, release, doc };
}

test('Save Copy, reopening the original and resaving lyrics use the intended preset, not a live sibling', async t => {
  const { graphs, writes, hosts } = studio(t);
  await engineBridge.syncSession(true);
  const first = graphs.at(-1)!;
  await state().confirmSaveProject({ mode: 'save-copy', projectName: 'Copy', targetParentDir: 'Studio/Projects' });
  assert.equal(state().currentBundleDir, original);
  hosts.set(first, 'Y2hhbmdlZA==');
  for (const [index, path] of [copy, original, original].entries()) {
    const prior = graphs.at(-1)!;
    await state().openProjectFile(path);
    await engineBridge.syncSession(true);
    const key = graphs.at(-1)!;
    assert.notEqual(key, prior);
    assert.equal(hosts.has(prior), false);
    assert.equal(hosts.get(key), gain.stateChunkB64);
    state().setLyrics('Just a lyric');
    useDawStore.setState({ hasUnsavedChanges: true });
    assert.equal(await state().requestSaveProject(), true);
    assert.equal(writes.length, index + 2);
    assert.equal(writes.at(-1)!.tracks[0].inserts[0].stateChunkB64, gain.stateChunkB64);
    assert.equal(writes.at(-1)!.tracks[0].inserts[0].id, gain.id);
    hosts.set(key, 'Y2hhbmdlZA==');
  }
  assert.equal(new Set(graphs).size, 4);
});

test('editor, parameter and state commands, Save As, Undo and bounce use one live host without leaking its key', async t => {
  const { graphs, requests, writes } = studio(t);
  await engineBridge.syncSession(true);
  const key = graphs.at(-1)!;
  await engineBridge.openExternalPluginEditor(gain.id, gain);
  await engineBridge.getExternalPluginParams(gain.id, gain);
  await engineBridge.setExternalPluginParam(gain.id, 7, 0.75);
  await engineBridge.getExternalPluginState(gain.id);
  await engineBridge.setExternalPluginState(gain.id, 'c2F2ZWQ=');
  await engineBridge.closeExternalPluginEditor(gain.id);
  state().setLyrics('Undo me');
  state().undo();
  assert.notEqual(state().notebook.lyrics, 'Undo me');
  state().redo();
  assert.equal(state().notebook.lyrics, 'Undo me');
  useDawStore.setState({ hasUnsavedChanges: true });
  await state().openProjectFile(copy); // Cancel the discard prompt.
  assert.equal(state().currentBundleDir, original);
  await state().confirmSaveProject({ mode: 'save-as', projectName: 'Copy', targetParentDir: 'Studio/Projects' });
  await engineBridge.syncSession(true);
  await bounce();
  assert.equal(state().currentBundleDir, copy);
  assert.notEqual(key, gain.id);
  assert.ok(graphs.every(id => id === key));
  assert.deepEqual(requests.map(([cmd]) => cmd), [
    'open_external_plugin_editor', 'get_external_plugin_params', 'set_external_plugin_param',
    'get_external_plugin_state', 'set_external_plugin_state', 'close_external_plugin_editor_cmd',
    'snapshot_external_plugin', 'export_bounce',
  ]);
  assert.ok(requests.every(([, id]) => id === key));
  assert.equal(writes[0].tracks[0].inserts[0].id, gain.id);
  assert.ok(!JSON.stringify(writes[0]).includes(key));
});

for (const cmd of ['snapshot_external_plugin', 'open_external_plugin_editor', 'export_bounce']) {
  test('the next graph waits for the prior host during ' + cmd, async t => {
    const { doc, graphs, release, requests } = studio(t, cmd);
    await engineBridge.syncSession(true);
    const first = graphs[0];
    const pending = cmd === 'snapshot_external_plugin' ? engineBridge.snapshotProjectPlugins(doc)
      : cmd === 'open_external_plugin_editor' ? engineBridge.openExternalPluginEditor(gain.id, gain) : bounce();
    assert.ok(state().importMonoBundleJson(doc).ok);
    const next = engineBridge.syncSession(true);
    await tick();
    assert.deepEqual(graphs, [first]);
    release();
    await Promise.all([pending, next]);
    assert.deepEqual(requests, [[cmd, first]]);
    assert.notEqual(graphs.at(-1), first);
  });
}

test('a late editor snapshot cannot change the identically named incoming insert', async t => {
  const { doc, release } = studio(t, 'get_external_plugin_state');
  const pending = state().captureExternalPluginState(doc.tracks[0].id, gain.id);
  assert.ok(state().importMonoBundleJson(doc).ok);
  release();
  await pending;
  assert.equal(state().tracks[0].inserts[0].stateChunkB64, gain.stateChunkB64);
});
