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
  const panel = {
    value: 0.75, meter: 0, readOnly: false, hold: false, unavailable: false, empty: false, warning: '',
    failOpen: false, failSave: false, snapshot: 'healthy', prompts: 0, discard: false,
    showing: false, closed: false, holdResponse: false, noControls: false,
    changeOnOpen: false, changeOnClose: false, loseAck: false,
  };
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
      slotId: string; spec: { state_chunk_b64: string }; message: string; finishEditing?: boolean; payload: FixturePayload; projectJson: string; bundleDir: string;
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
        case 'snapshot_external_plugin': {
          if (panel.snapshot === 'interrupted') throw new Error('The plug-in host stopped responding. Remove and reinsert this effect to retry.');
          if (panel.snapshot === 'missing') return null;
          const snapshot = {
            ...args.spec, state_chunk_b64: hosts.get(args.slotId) ?? args.spec.state_chunk_b64,
            param_overrides: { 7: panel.value },
          };
          if (panel.snapshot === 'changed') return { ...snapshot, uid: 'another-plugin' };
          if (panel.snapshot === 'empty') return { ...snapshot, state_chunk_b64: '' };
          if (panel.snapshot === 'invalid') return { ...snapshot, param_overrides: { 7: null } };
          return snapshot;
        }
        case 'open_external_plugin_editor':
          if (panel.failOpen) throw new Error('Unavailable editor');
          panel.showing = true;
          if (panel.changeOnOpen) panel.value = 0.1875;
          if (panel.loseAck) throw new Error('Timed out opening native plugin editor window');
          return;
        case 'get_external_plugin_params': {
          if (panel.hold) await gate;
          if (panel.unavailable) throw new Error('Unavailable worker');
          if (panel.empty) return [];
          if (args.finishEditing) {
            panel.showing = false;
            panel.closed = true;
            if (panel.changeOnClose) panel.value = 0.1875;
          }
          const parameters = panel.noControls ? [] : [
            { id: 7, read_only: panel.readOnly, display: String(panel.meter), value_normalized: panel.value },
            { id: 8, read_only: true, value_normalized: panel.meter },
          ];
          if (panel.holdResponse) await gate;
          if (args.finishEditing === undefined) return parameters;
          return { parameters, editor_closed: args.finishEditing };
        }
        case 'get_external_plugin_state': return 'b2xk';
        case 'export_bounce': requests.push([cmd, args.request.session.tracks[0].inserts[0].id]); return {};
        case 'workspace_save_project_as':
        case 'save_project_bundle':
          if (panel.failSave) throw new Error('Disk full');
          writes.push(JSON.parse(args.projectJson));
          return { bundle_dir: copy, project_json: args.projectJson, manifest_revision: 'saved' };
        case 'load_project_bundle':
          return { bundle_dir: args.bundleDir, project_json: JSON.stringify(doc), manifest_revision: 'opened' };
        case 'confirm_project_action': panel.prompts++; panel.warning = args.message; return panel.discard;
        case 'fl_files': return ['Fixture.flp'];
        case 'read_fl_project': throw new Error('Fixture FL read failed');
      }
    },
  } } });
  t.after(async () => {
    release();
    await tick();
    state().clearToast();
    engineBridge.beginPluginSession();
    Reflect.deleteProperty(globalThis, 'window');
  });
  return { graphs, requests, writes, hosts, release, doc, panel };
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
    'get_external_plugin_params', 'open_external_plugin_editor', 'get_external_plugin_params', 'set_external_plugin_param',
    'get_external_plugin_state', 'set_external_plugin_state', 'close_external_plugin_editor_cmd',
    'get_external_plugin_params', 'snapshot_external_plugin', 'export_bounce',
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
    await tick(); // An editor first reads the live slot's writable controls.
    if (cmd === 'open_external_plugin_editor') assert.equal(requests.at(-1)?.[0], cmd);
    assert.ok(state().importMonoBundleJson(doc).ok);
    const next = engineBridge.syncSession(true);
    await tick();
    assert.deepEqual(graphs, [first]);
    release();
    await Promise.all([pending, next]);
    assert.deepEqual(requests, cmd === 'open_external_plugin_editor'
      ? [['get_external_plugin_params', first], [cmd, first]] : [[cmd, first]]);
    assert.equal(state().refreshPluginEdits(), undefined);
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

test('opening a native editor, transport, meters and opaque state are not edits', async t => {
  const { requests, graphs, hosts, panel } = studio(t);
  await engineBridge.syncSession(true);
  assert.equal(state().refreshPluginEdits(), undefined);
  await engineBridge.openExternalPluginEditor(gain.id, gain);
  panel.meter = 0.9;
  hosts.set(graphs[0], 'Y2hhbmdlZA==');
  panel.value = 0.75000001;
  useDawStore.setState({ isPlaying: true });
  state().stop();
  await tick();
  assert.deepEqual(requests.map(([cmd]) => cmd), ['get_external_plugin_params', 'open_external_plugin_editor']);
  await state().refreshPluginEdits();
  assert.equal(state().hasUnsavedChanges, false);
  await state().openProjectFile(copy);
  assert.equal(panel.prompts, 0);
  assert.equal(state().currentBundleDir, copy);
  assert.equal(state().refreshPluginEdits(), undefined);
});

test('native knob-only edits survive editor reopen and Cancel; Discard clears the previous watch', async t => {
  const { panel, writes } = studio(t);
  await engineBridge.openExternalPluginEditor(gain.id, gain);
  panel.value = 0.1875;
  await engineBridge.openExternalPluginEditor(gain.id, gain);
  await state().openProjectFile(copy);
  assert.equal(panel.prompts, 1);
  assert.equal(state().currentBundleDir, original);
  assert.equal(state().hasUnsavedChanges, true);
  assert.equal(writes.length, 0);
  panel.discard = true;
  await state().openProjectFile(copy);
  assert.equal(panel.prompts, 2);
  assert.equal(state().currentBundleDir, copy);
  assert.equal(state().hasUnsavedChanges, false);
  assert.equal(state().refreshPluginEdits(), undefined);
});

test('only a successful active Save advances the watched checkpoint; late edits survive', async t => {
  const { panel, writes, release } = studio(t, 'save_project_bundle');
  await engineBridge.openExternalPluginEditor(gain.id, gain);
  panel.value = 0.5;
  await state().confirmSaveProject({ mode: 'save-copy', projectName: 'Copy', targetParentDir: 'Studio/Projects' });
  await state().refreshPluginEdits();
  assert.equal(state().hasUnsavedChanges, true);
  const saving = state().requestSaveProject();
  await tick();
  panel.value = 0.3;
  release();
  assert.equal(await saving, true);
  assert.equal(writes.at(-1)!.tracks[0].inserts[0].externalParams?.[7], 0.5);
  await state().refreshPluginEdits();
  assert.equal(state().hasUnsavedChanges, true);
  panel.failSave = true;
  assert.equal(await state().requestSaveProject(), false);
  assert.equal(state().hasUnsavedChanges, true);
  panel.failSave = false;
  assert.equal(await state().requestSaveProject(), true);
  await state().refreshPluginEdits();
  assert.equal(state().hasUnsavedChanges, false);
  panel.value = 0.25;
  await state().confirmSaveProject({ mode: 'save-as', projectName: 'Copy', targetParentDir: 'Studio/Projects' });
  await state().refreshPluginEdits();
  assert.equal(state().hasUnsavedChanges, false);
  assert.equal(writes.at(-1)!.tracks[0].inserts[0].externalParams?.[7], 0.25);
});

test('unavailable or read-only editors do not dirty a project; losing a previously readable worker asks', async t => {
  const { panel } = studio(t);
  panel.readOnly = true;
  await engineBridge.openExternalPluginEditor(gain.id, gain);
  assert.equal(state().refreshPluginEdits(), undefined);
  panel.readOnly = false;
  await engineBridge.openExternalPluginEditor(gain.id, gain);
  panel.unavailable = true;
  await state().openProjectFile(copy);
  assert.equal(panel.prompts, 1);
  assert.match(panel.warning, /plug-in did not return its settings/i);
  assert.equal(state().currentBundleDir, original);
  assert.equal(state().hasUnsavedChanges, false);
  panel.unavailable = false;
  panel.empty = true; // a bare fallback [] is not a verified no-control instrument
  assert.match(await state().refreshPluginEdits() ?? '', /plug-in/i);
  panel.empty = false;
  assert.equal(await state().refreshPluginEdits(), undefined);
  assert.equal(state().hasUnsavedChanges, false);
});

test('a stale parameter reply cannot dirty, close or replace the next project', async t => {
  const { panel, release, doc } = studio(t);
  await engineBridge.openExternalPluginEditor(gain.id, gain);
  panel.hold = true;
  panel.value = 0.25;
  const opening = state().openProjectFile(copy);
  await tick();
  assert.ok(state().importMonoBundleJson(doc).ok);
  useDawStore.setState({ hasUnsavedChanges: false });
  release();
  await assert.rejects(opening, /session changed/i);
  assert.equal(state().currentBundleDir, original);
  assert.equal(state().hasUnsavedChanges, false);
  assert.equal(panel.prompts, 0);
});

test('Update waits for a successful knob-only Save before handing off to the installer', async t => {
  const { panel, writes } = studio(t);
  const install = t.mock.method(engineBridge, 'downloadAndInstallUpdate', async () => {});
  useDawStore.setState({
    updateInfo: {
      current_version: '1', latest_version: '2', update_available: true,
      release_name: 'MONOLITH', release_notes: '', release_url: '', published_at: '',
      installer_url: 'https://example.invalid/update', installer_name: 'setup.exe', installer_size_bytes: 123,
    },
  });
  await engineBridge.openExternalPluginEditor(gain.id, gain);
  panel.value = 0.125;
  panel.unavailable = true;
  await state().installAvailableUpdate();
  assert.match(state().updateError ?? '', /plug-in did not return its settings/i);
  assert.equal(install.mock.callCount(), 0);
  assert.equal(writes.length, 0);
  panel.unavailable = false;
  panel.failSave = true;
  await state().installAvailableUpdate();
  assert.equal(install.mock.callCount(), 0);
  assert.equal(state().hasUnsavedChanges, true);
  panel.failSave = false;
  await state().installAvailableUpdate();
  assert.equal(writes.at(-1)!.tracks[0].inserts[0].externalParams?.[7], 0.125);
  assert.equal(install.mock.callCount(), 1);
});

for (const failure of ['unavailable', 'empty'] as const) {
  test('an initial ' + failure + ' read cannot turn a post-open edit into a clean baseline', async t => {
    const { panel, requests, writes } = studio(t);
    panel[failure] = true;
    panel.changeOnOpen = true;
    await engineBridge.openExternalPluginEditor(gain.id, gain);
    panel[failure] = false;
    assert.deepEqual(requests.map(([cmd]) => cmd), ['get_external_plugin_params', 'open_external_plugin_editor']);
    await state().openProjectFile(copy);
    assert.equal(panel.prompts, 1);
    assert.equal(state().currentBundleDir, original);
    assert.equal(state().hasUnsavedChanges, true);
    assert.equal(await state().requestSaveProject(), true);
    assert.equal(writes.at(-1)!.tracks[0].inserts[0].externalParams?.[7], 0.1875);
    await state().refreshPluginEdits();
    assert.equal(state().hasUnsavedChanges, false);
  });
}

test('verified no-control editors are distinct from a worker that failed to answer', async t => {
  const { panel } = studio(t);
  panel.noControls = true;
  await engineBridge.openExternalPluginEditor(gain.id, gain);
  assert.equal(state().refreshPluginEdits(), undefined);
  assert.equal(state().hasUnsavedChanges, false);
});

test('the editor is quiescent before its final read; a pending transition cannot reopen it', async t => {
  const { panel, release } = studio(t);
  await engineBridge.openExternalPluginEditor(gain.id, gain);
  assert.equal(panel.showing, true);
  panel.holdResponse = true;
  panel.changeOnClose = true;
  const transition = state().openProjectFile(copy);
  await tick();
  assert.equal(panel.closed, true);
  assert.equal(panel.showing, false);
  await assert.rejects(engineBridge.openExternalPluginEditor(gain.id, gain), /project check/);
  assert.equal(panel.prompts, 0);
  release();
  await transition;
  assert.equal(panel.prompts, 1);
  assert.equal(state().currentBundleDir, original);
  await engineBridge.openExternalPluginEditor(gain.id, gain);
  assert.equal(panel.showing, true);
  assert.equal(panel.value, 0.1875);
});

test('a failed open with readable unchanged controls does not prompt or dirty a project', async t => {
  const { panel } = studio(t);
  panel.failOpen = true;
  await assert.rejects(engineBridge.openExternalPluginEditor(gain.id, gain));
  await state().openProjectFile(copy);
  assert.equal(panel.prompts, 0);
  assert.equal(state().currentBundleDir, copy);
  assert.equal(state().hasUnsavedChanges, false);
});

for (const unknown of [false, true]) {
  test('lost editor acknowledgment keeps the ' + (unknown ? 'unknown' : 'pre-open') + ' baseline', async t => {
    const { panel, writes } = studio(t);
    panel.unavailable = unknown;
    panel.loseAck = true;
    panel.changeOnOpen = true;
    await assert.rejects(engineBridge.openExternalPluginEditor(gain.id, gain), /Timed out/);
    assert.equal(panel.showing, true);
    panel.unavailable = false;
    await state().openProjectFile(copy);
    assert.equal(panel.closed, true);
    assert.equal(panel.prompts, 1);
    assert.equal(state().currentBundleDir, original);
    assert.equal(await state().requestSaveProject(), true);
    assert.equal(writes.at(-1)!.tracks[0].inserts[0].externalParams?.[7], 0.1875);
  });
}

test('foreign import keeps a checked native editor closed until a failing read returns', async t => {
  const { panel, requests, release } = studio(t, 'read_fl_project');
  useDawStore.setState({ workspace: {
    needs_setup: false, projects_root: 'Studio', suggested_default: 'Studio',
    last_opened_bundle: original, bounces_dir: null, library_dir: null, projects: [], templates: [], custom_plugin_paths: [],
  } });
  await engineBridge.syncSession(true);
  await engineBridge.openExternalPluginEditor(gain.id, gain);
  const trackId = state().tracks[0].id;
  assert.equal(panel.showing, true);
  const importing = state().openProjectPath('Fixture.flp', 'fl');
  await tick();
  assert.equal(panel.closed, true);
  state().openPluginWindow(trackId, gain.id);
  await tick();
  assert.equal(panel.showing, false);
  assert.match(state().toastMessage ?? '', /project import to finish/);
  assert.equal(requests.filter(([cmd]) => cmd === 'open_external_plugin_editor').length, 1);
  release();
  await assert.rejects(importing, /Fixture FL read failed/);
  assert.equal(state().currentBundleDir, original);
  state().openPluginWindow(trackId, gain.id);
  await tick();
  assert.equal(panel.showing, true);
  assert.equal(requests.filter(([cmd]) => cmd === 'open_external_plugin_editor').length, 2);
});


test('an interrupted live read preserves all save destinations, the old receipt and the active edit until retry', async t => {
  const { hosts, graphs, panel, writes } = studio(t);
  await engineBridge.syncSession(true);
  await engineBridge.openExternalPluginEditor(gain.id, gain);
  hosts.set(graphs[0], 'bGl2ZQ==');
  panel.value = 0.1875;
  assert.equal(await state().saveCurrentProject(), true);
  assert.equal(writes[0].tracks[0].inserts[0].stateChunkB64, 'bGl2ZQ==');
  assert.equal(panel.showing, true);
  const saved = structuredClone(writes[0]);
  const revision = state().currentDocumentRevision;
  state().setLyrics('An unsaved bridge');
  panel.value = 0.3125;
  panel.snapshot = 'interrupted';
  for (const silent of [false, true]) {
    assert.equal(await state().saveCurrentProject(silent), false);
    assert.match(state().projectSaveError!, /Could not capture plug-in: .*Gain.*host stopped responding.*retry/);
    assert.doesNotMatch(state().projectSaveError!, /remove and reinsert/i);
  }
  for (const mode of ['save-as', 'save-copy'] as const) {
    await assert.rejects(state().confirmSaveProject({ mode, projectName: 'Other', targetParentDir: 'Studio/Projects' }),
      /host stopped responding/);
  }
  await assert.rejects(state().saveProjectAsTemplate('Other'), /host stopped responding/);
  useDawStore.setState({ editRecoveryEnabled: true });
  assert.equal(await state().captureEditRecovery(true), null);
  assert.match(state().editRecoveryError!, /host stopped responding/);
  assert.equal(state().currentBundleDir, original);
  assert.equal(state().currentDocumentRevision, revision);
  assert.equal(state().notebook.lyrics, 'An unsaved bridge');
  assert.equal(state().hasUnsavedChanges, true);
  assert.deepEqual(writes, [saved]);
  panel.snapshot = 'healthy';
  assert.equal(await state().requestSaveProject(), true);
  assert.equal(writes[1].tracks[0].inserts[0].externalParams?.[7], 0.3125);
  assert.equal(writes[1].session.notebook?.lyrics, 'An unsaved bridge');
  assert.equal(state().hasUnsavedChanges, false);
  assert.equal(state().projectSaveError, null);
  assert.equal(panel.showing, true);
});

test('missing in a newly opened project preserves its exact stored preset, unlike a disappeared live host', async t => {
  const { panel, doc, writes } = studio(t);
  await engineBridge.syncSession(true);
  assert.equal(await state().saveCurrentProject(), true);
  panel.snapshot = 'missing';
  assert.equal(await state().saveCurrentProject(), false);
  assert.equal(writes.length, 1);
  assert.ok(state().importMonoBundleJson(doc).ok);
  useDawStore.setState({ currentBundleDir: copy, projectNamedByUser: true });
  state().setLyrics('No plug-in installed here');
  assert.equal(await state().saveCurrentProject(), true);
  assert.deepEqual(writes[1].tracks[0].inserts[0], doc.tracks[0].inserts[0]);
  assert.equal(writes[1].session.notebook?.lyrics, 'No plug-in installed here');
});

for (const response of ['changed', 'empty', 'invalid']) {
  test('refuse a ' + response + ' live plug-in snapshot before publishing the project', async t => {
    const { panel, writes } = studio(t);
    await engineBridge.syncSession(true);
    panel.snapshot = response;
    assert.equal(await state().saveCurrentProject(), false);
    assert.match(state().projectSaveError!, /Could not capture plug-in/);
    assert.equal(writes.length, 0);
  });
}


test('a JSON backup captures live knobs without saving, altering Undo, or advancing the editor baseline', async t => {
  const { hosts, graphs, panel, writes } = studio(t);
  await engineBridge.syncSession(true);
  await engineBridge.openExternalPluginEditor(gain.id, gain);
  panel.value = 0.1875;
  hosts.set(graphs[0], 'bGl2ZQ==');
  const before = state();
  const backup = await state().captureManifestBackup();
  assert.equal(backup.tracks[0].inserts[0].stateChunkB64, 'bGl2ZQ==');
  assert.equal(backup.tracks[0].inserts[0].externalParams?.[7], 0.1875);
  assert.equal(backup.tracks[0].inserts[0].id, gain.id);
  assert.equal(state().currentBundleDir, before.currentBundleDir);
  assert.equal(state().currentDocumentRevision, before.currentDocumentRevision);
  assert.equal(state().commandHistory, before.commandHistory);
  assert.equal(state().hasUnsavedChanges, false);
  assert.equal(panel.showing, true);
  assert.deepEqual(writes, []);
  await state().refreshPluginEdits();
  assert.equal(state().hasUnsavedChanges, true);
});

test('backup failures keep draft lyrics and the project warning, and can retry without a disk save', async t => {
  const { panel, writes } = studio(t);
  await engineBridge.syncSession(true);
  state().setLyrics('Save these lyrics separately');
  // The fixture does not install the app's startup dirty-state subscription.
  useDawStore.setState({ hasUnsavedChanges: true, projectSaveError: 'Original is read-only' });
  const history = state().commandHistory;
  panel.snapshot = 'interrupted';
  await assert.rejects(state().captureManifestBackup(), /host stopped responding/);
  panel.snapshot = 'healthy';
  const backup = await state().captureManifestBackup();
  assert.equal(backup.session.notebook?.lyrics, 'Save these lyrics separately');
  assert.equal(state().commandHistory, history);
  assert.equal(state().hasUnsavedChanges, true);
  assert.equal(state().projectSaveError, 'Original is read-only');
  assert.deepEqual(writes, []);
});

test('a JSON backup of a missing plug-in preserves the exact original preset without opening its editor', async t => {
  const { panel, doc, requests, writes } = studio(t);
  panel.snapshot = 'missing';
  const backup = await state().captureManifestBackup();
  assert.deepEqual(backup.tracks[0].inserts[0], doc.tracks[0].inserts[0]);
  assert.deepEqual(requests.map(([cmd]) => cmd), ['snapshot_external_plugin']);
  assert.deepEqual(writes, []);
});

for (const change of ['edit', 'reopen'] as const) {
  test('a delayed JSON backup cannot publish a stale draft after ' + change, async t => {
    const { release, writes, doc } = studio(t, 'snapshot_external_plugin');
    await engineBridge.syncSession(true);
    const pending = state().captureManifestBackup();
    await tick();
    if (change === 'edit') state().setLyrics('Newer revision');
    else assert.ok(state().importMonoBundleJson(doc).ok);
    release();
    await assert.rejects(pending, /session changed/);
    assert.deepEqual(writes, []);
    if (change === 'edit') assert.equal(state().notebook.lyrics, 'Newer revision');
  });
}
