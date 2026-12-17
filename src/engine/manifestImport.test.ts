import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialRegions, createInitialTracks, createStockPlugin } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import { engineBridge } from './tauriBridge';
import { manifestUsesMedia, readProjectManifest } from './manifestImport';
import type { WorkspaceStatus } from '../types/daw';

const state = useDawStore.getState;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const source = 'Studio/Projects/Old.mono';
const latest = 'Studio/Projects/Incoming.mono';
const oldRevision = 'a'.repeat(64) + ':' + 'b'.repeat(64);
const receipt = 'c'.repeat(64) + ':' + 'd'.repeat(64);

function desktop(t: test.TestContext, options: {
  wrongFolder?: boolean; cancel?: boolean; hold?: string; fail?: string; picked?: string | null; wrongDestination?: boolean; replaced?: boolean;
} = {}) {
  const workspace: WorkspaceStatus = {
    needs_setup: false, projects_root: 'Studio', suggested_default: 'Studio',
    last_opened_bundle: source, bounces_dir: null, library_dir: null,
    projects: [], templates: [], custom_plugin_paths: [],
  };
  useDawStore.setState({
    ...useDawStore.getInitialState(), currentBundleDir: source, currentDocumentRevision: oldRevision,
    projectNamedByUser: true, workspace, bundleModalOpen: true, projectTitle: 'Old', hasUnsavedChanges: true,
    tracks: createInitialTracks(), regions: [], sourceBeats: [],
    notebook: { sections: [], mixes: [], lyrics: 'Keep me' },
  }, true);
  const doc = state().exportMonoBundleJson('Incoming');
  doc.session.notebook = { sections: [], mixes: [], lyrics: 'Other lyric' };
  const file = { text: async () => JSON.stringify(doc) };
  const calls: string[] = [];
  const registered: string[] = [];
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { __TAURI_INTERNALS__: {
      async invoke(cmd: string, args: Record<string, unknown>) {
        calls.push(cmd);
        if (cmd === options.hold) { options.hold = ''; await held; }
        if (cmd === options.fail) { options.fail = ''; throw new Error('Failed at ' + cmd); }
        switch (cmd) {
          case 'dialog_pick_mono_bundle': return latest;
          case 'dialog_pick_folder': return options.picked === undefined ? source : options.picked;
          case 'confirm_project_action': return !options.cancel;
          case 'load_project_bundle':
            assert.equal(args.deferActivation, true);
            return { bundle_dir: options.wrongFolder ? source : latest, project_json: JSON.stringify(doc),
              manifest_revision: options.replaced && calls.includes('confirm_project_action') ? oldRevision : receipt };
          case 'workspace_import_manifest_copy':
            assert.equal(args.expectedRevision, options.picked ? null : oldRevision);
            assert.equal(args.sourceBundleDir, options.picked ?? source);
            return { bundle_dir: options.wrongDestination ? source : latest, project_json: args.projectJson, manifest_revision: receipt };
          case 'workspace_record_opened_bundle':
            assert.equal(state().currentBundleDir, latest);
            assert.equal(args.expectedRevision, receipt);
            registered.push(String(args.bundleDir));
            return;
          case 'workspace_save_project_as':
            assert.equal(args.sourceBundleDir, null);
            assert.equal(args.expectedRevision, null);
            assert.equal(args.namingScratch, false);
            return { bundle_dir: latest, project_json: args.projectJson, manifest_revision: receipt };
          case 'workspace_status': return { ...workspace, last_opened_bundle: registered.at(-1) ?? source };
        }
      },
    } },
  });
  t.mock.method(engineBridge, 'snapshotProjectPlugins', async (bundle: typeof doc) => bundle);
  const untouched = () => {
    assert.equal(state().notebook.lyrics, 'Keep me');
    assert.equal(state().currentBundleDir, source);
    assert.equal(state().currentDocumentRevision, oldRevision);
    assert.ok(state().hasUnsavedChanges && state().bundleModalOpen && !state().savingProject);
    assert.deepEqual(registered, []);
    assert.ok(!calls.includes('save_project_bundle') && !calls.includes('clear_recovery_session'));
  };
  t.after(async () => {
    finish(); await tick(); state().clearToast(); Reflect.deleteProperty(globalThis, 'window');
  });
  return { calls, registered, doc, file, finish, untouched };
}

test('a failed read or malformed manifest cannot prompt, alter history or clear the song', async t => {
  const { doc, calls, untouched } = desktop(t);
  const history = state().commandHistory;
  await assert.rejects(state().openProjectFile({ text: async () => { throw new Error('read failed'); } }), /read failed/);
  for (const raw of ['{', '{}', JSON.stringify({ ...doc, tracks: [null] }), JSON.stringify({ ...doc, regions: [{}] })]) {
    await assert.rejects(state().openProjectFile({ text: async () => raw }), /parse|unsupported|invalid/i);
  }
  assert.ok(!calls.includes('confirm_project_action'));
  assert.equal(state().commandHistory, history);
  untouched();
});

test('invalid automation points are rejected before either path asks to discard the active song', async t => {
  const { doc, file, calls, untouched } = desktop(t);
  const track = doc.tracks[0];
  const volume = { param: 'volume' as const, visible: true, points: [{ id: 'start', beat: 0, value: 0 }] };
  track.showAutomation = true;
  track.automationLanes = [volume];
  assert.doesNotThrow(() => readProjectManifest(JSON.stringify(doc)));
  for (const bad of [null, {}, { beat: 1, value: 0.4 }, { id: 'bad', beat: null, value: 0.2 },
    { id: 'bad', beat: 1, value: 'broken' }, { id: 'bad', beat: 1, value: 2 }]) {
    volume.points = [bad] as typeof volume.points;
    await assert.rejects(state().openProjectFile(file), /invalid/i);
    await assert.rejects(state().openProjectFile(), /invalid/i);
  }
  assert.ok(!calls.includes('confirm_project_action'));
  untouched();
});

test('unsafe rendered labels, meter values and timeline data fail both paths before discard', async t => {
  const { doc, file, calls, untouched } = desktop(t);
  const track = doc.tracks[0];
  const slot = createStockPlugin('gain');
  track.inserts.push(slot);
  doc.regions = createInitialRegions();
  const clip = doc.regions[0];
  assert.ok(clip);
  assert.doesNotThrow(() => readProjectManifest(JSON.stringify(doc)));
  const history = state().commandHistory;
  const invalid: [object, Record<string, unknown>][] = [
    [doc.session, { keyRoot: {} }], [doc.session, { keyScale: [] }], [doc.session, { timeSigDen: {} }],
    [doc.session, { timeSigNum: 2 ** 32 }], [doc.session, { timeSigNum: 0.125 }],
    [clip, { name: {} }], [clip, { fadeInCurve: 'broken' }], [slot, { name: {} }],
    [slot, { params: { gainDb: {} } }], [slot, { eqBands: [null] }],
    [track, { sends: [{ targetBusId: 'master', levelDb: 'loud' }] }],
    [clip, { activeGates: [null] }], [clip, { midiNotes: [null] }], [clip, { trimmedMidiNotes: [null] }],
    [clip, { takeFolder: { takes: [{ id: 'a', name: {} }], segments: [] } }],
    [doc.referenceTrack, { name: {} }],
  ];
  for (const [target, patch] of invalid) {
    const key = Object.keys(patch)[0];
    const prior = Object.getOwnPropertyDescriptor(target, key);
    Object.assign(target, patch);
    await assert.rejects(state().openProjectFile(file), /invalid/i);
    await assert.rejects(state().openProjectFile(), /invalid/i);
    if (prior) Object.defineProperty(target, key, prior);
    else Reflect.deleteProperty(target, key);
  }
  assert.ok(!calls.includes('confirm_project_action'));
  assert.equal(state().commandHistory, history);
  untouched();
  // Older Logic imports load in 4/4 when their meter is missing or zero.
  assert.doesNotThrow(() => readProjectManifest(JSON.stringify({
    ...doc, session: { ...doc.session, timeSigNum: undefined, timeSigDen: 0 },
  })));
});

for (const folder of [true, false]) {
  test((folder ? 'Open folder' : 'Import JSON') + ' honors Cancel and can retry the same selection', async t => {
    const options = { cancel: true };
    const { file, calls, registered, untouched } = desktop(t, options);
    const run = () => state().openProjectFile(folder ? undefined : file);
    await run();
    assert.equal(calls.filter(c => c === 'confirm_project_action').length, 1);
    untouched();
    options.cancel = false;
    await run();
    assert.equal(state().notebook.lyrics, 'Other lyric');
    assert.equal(state().bundleModalOpen, false);
    assert.equal(state().currentBundleDir, folder ? latest : null);
    assert.equal(state().currentDocumentRevision, folder ? receipt : null);
    assert.equal(state().hasUnsavedChanges, !folder);
    assert.equal(state().projectNamedByUser, folder);
    assert.deepEqual(registered, folder ? [latest] : []);
  });
}

test('folder changed during the discard prompt does not replace the session or update Recents', async t => {
  const { untouched } = desktop(t, { replaced: true });
  await assert.rejects(state().openProjectFile(), /selected project changed/i);
  untouched();
});

for (const path of [latest, latest + '/incoming.monolith', latest + '/project.json']) {
  test('direct open validates before asking, accepts only its containing folder, and can retry: ' + path, async t => {
    const options = { cancel: true, wrongFolder: false };
    const { doc, calls, untouched, registered } = desktop(t, options);
    const original = doc.session.keyRoot;
    Object.assign(doc.session, { keyRoot: {} });
    await assert.rejects(state().openProjectPath(path), /invalid/i);
    doc.session.keyRoot = original;
    options.wrongFolder = true;
    await assert.rejects(state().openProjectPath(path), /does not belong/i);
    assert.ok(!calls.includes('confirm_project_action') && !calls.includes('dialog_pick_mono_bundle'));
    untouched();
    options.wrongFolder = false;
    await state().openProjectPath(path);
    untouched();
    options.cancel = false;
    await state().openProjectPath(path);
    assert.deepEqual(registered, [latest]);
    assert.equal(state().currentBundleDir, latest);
    assert.equal(state().currentDocumentRevision, receipt);
    assert.equal(state().notebook.lyrics, 'Other lyric');
    assert.ok(!state().hasUnsavedChanges && state().projectNamedByUser);
  });
}

test('delayed project row or linked launch cannot discard edits made while reading the document', async t => {
  const { calls, finish, registered } = desktop(t, { hold: 'load_project_bundle' });
  const opening = state().openProjectPath(latest + '/incoming.monolith');
  await tick();
  state().setLyrics('Later note');
  finish();
  await assert.rejects(opening, /session changed/i);
  assert.equal(state().notebook.lyrics, 'Later note');
  assert.equal(state().currentBundleDir, source);
  assert.ok(!calls.includes('confirm_project_action'));
  assert.deepEqual(registered, []);
});

test('standalone JSON cannot inherit a folder through Ctrl+S, a scratch lease or a plug-in ID', async t => {
  const { file, calls, doc } = desktop(t);
  useDawStore.setState({ scratchBundleDir: source, projectNamedByUser: false });
  const oldIds = new Set(doc.tracks.flatMap(track => track.inserts.map(i => i.id)));
  await state().openProjectFile(file);
  assert.equal(state().scratchBundleDir, null);
  assert.ok(state().tracks.every(track => track.inserts.every(i => !oldIds.has(i.id))));
  assert.equal(await state().requestSaveProject(), false);
  assert.ok(state().saveModalOpen && state().saveModalMode === 'first-save');
  assert.ok(!calls.includes('save_project_bundle'));
  await state().confirmSaveProject({ mode: 'first-save', projectName: 'Incoming', targetParentDir: 'Studio/Projects' });
  assert.equal(state().currentBundleDir, latest);
  assert.equal(state().currentDocumentRevision, receipt);
});

test('an unconfirmed media source cannot stage a copy or discard an edit', async t => {
  const options: { picked: string | null; cancel: boolean } = { picked: null, cancel: false };
  const { file, doc, calls, untouched } = desktop(t, options);
  doc.directories.audio = ['audio/take.wav'];
  await state().openProjectFile(file);
  assert.ok(!calls.includes('confirm_project_action'));
  untouched();
  options.picked = 'Chosen.mono'; options.cancel = true;
  await state().openProjectFile(file);
  assert.ok(!calls.includes('workspace_import_manifest_copy'));
  untouched();
});

for (const picked of [undefined, 'External.mono']) {
  test('media copy from ' + (picked ?? 'the original project') + ' retries safely and opens only its new folder', async t => {
    const { file, doc, registered, untouched } = desktop(t, { picked, fail: 'workspace_import_manifest_copy' });
    doc.directories.audio = ['audio/take.wav'];
    await assert.rejects(state().openProjectFile(file), /failed at/i);
    untouched();
    await state().openProjectFile(file);
    assert.equal(state().scratchBundleDir, latest);
    assert.equal(state().currentDocumentRevision, receipt);
    assert.ok(!state().projectNamedByUser && state().hasUnsavedChanges);
    assert.deepEqual(registered, [latest]);
    assert.equal(await state().requestSaveProject(), false);
    assert.equal(state().saveModalMode, 'first-save');
  });
}

test('even a malformed worker response cannot authorize the source as the imported output', async t => {
  const { file, doc, untouched } = desktop(t, { wrongDestination: true });
  doc.directories.audio = ['audio/take.wav'];
  await assert.rejects(state().openProjectFile(file), /separate working folder/);
  untouched();
});

for (const hold of ['load_project_bundle', 'confirm_project_action', 'workspace_import_manifest_copy']) {
  test('a delayed ' + hold + ' cannot take over after newer edits', async t => {
    const { file, registered, doc, finish } = desktop(t, { hold });
    doc.directories.audio = ['audio/take.wav'];
    const pending = state().openProjectFile(hold === 'load_project_bundle' ? undefined : file);
    await tick();
    assert.equal(state().savingProject, true);
    await assert.rejects(state().openProjectBundle('Other.mono'), /saving/i);
    state().setLyrics('New recording notes');
    finish();
    await assert.rejects(pending, /session changed/i);
    assert.equal(state().notebook.lyrics, 'New recording notes');
    assert.equal(state().currentBundleDir, source);
    assert.equal(state().savingProject, false);
    assert.deepEqual(registered, []);
  });
}

test('active recording or saving prevents both manifest actions before the picker', async t => {
  const { file, calls } = desktop(t);
  for (const busy of [{ isRecording: true }, { savingProject: true }]) {
    useDawStore.setState(busy);
    await assert.rejects(state().openProjectFile(file), /recording|saving/i);
    await assert.rejects(state().openProjectFile(), /recording|saving/i);
    useDawStore.setState({ isRecording: false, savingProject: false });
  }
  assert.deepEqual(calls, []);
});

test('media references cannot bypass source selection through an empty file list', async t => {
  const { doc } = desktop(t);
  assert.equal(manifestUsesMedia(readProjectManifest(JSON.stringify(doc))), false);
  doc.referenceTrack = { ...doc.referenceTrack, loaded: true, filePath: 'audio/ref.wav' };
  assert.equal(manifestUsesMedia(readProjectManifest(JSON.stringify(doc))), true);
});
