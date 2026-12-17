import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialTracks, DEFAULT_REFERENCE_TRACK } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import type { MonoProjectBundle } from '../types/daw';

const state = useDawStore.getState;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const oldReference = { ...DEFAULT_REFERENCE_TRACK, loaded: true, name: 'Old.wav', filePath: 'audio/old.wav' };

function desktop(t: test.TestContext, delay = '') {
  const calls: string[] = [];
  const writes: MonoProjectBundle[] = [];
  const mock = { failure: '', source: 'D:\\Audio\\Ref.flac', result: {
    name: 'Ref.flac', wav_relative_path: 'audio/ref.wav', integrated_lufs: -12.2,
  } };
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: {
    async invoke(cmd: string, args: { bundleDir: string; projectJson: string; sourcePath: string }) {
      calls.push(cmd);
      if (cmd === delay) await gate;
      if (cmd === mock.failure) throw new Error('Media offline');
      if (cmd === 'dialog_pick_audio_file') return mock.source;
      if (cmd === 'analyze_reference_audio') {
        assert.equal(args.sourcePath, mock.source);
        assert.equal(args.bundleDir, 'Original.mono');
        return mock.result;
      }
      if (cmd === 'save_project_bundle') {
        writes.push(JSON.parse(args.projectJson));
        return { project_file: args.bundleDir, manifest_revision: 'b'.repeat(64) };
      }
    },
  } } });
  useDawStore.setState({
    ...useDawStore.getInitialState(), tracks: createInitialTracks(), regions: [], projectTitle: 'Original',
    currentBundleDir: 'Original.mono', projectNamedByUser: true, referenceTrack: oldReference,
    refreshWorkspaceStatus: async () => {},
  }, true);
  t.after(async () => {
    finish(); await tick(); state().clearToast(); Reflect.deleteProperty(globalThis, 'window');
  });
  return { calls, writes, mock, finish };
}

for (const stage of ['dialog_pick_audio_file', 'analyze_reference_audio']) {
  test('reference completion cannot replace an A/B source after reopening the same path during ' + stage, async t => {
    const { finish, calls } = desktop(t, stage);
    const pending = state().pickAndLoadReferenceTrack();
    await tick();
    const replacement = state().exportMonoBundleJson('Different session');
    replacement.referenceTrack = { ...DEFAULT_REFERENCE_TRACK };
    assert.equal(state().importMonoBundleJson(replacement).ok, true);
    finish();
    await pending;
    assert.equal(state().referenceTrack.loaded, false);
    assert.equal(state().stemImports.length, 0);
    assert.equal(state().canUndo, false);
    if (stage === 'dialog_pick_audio_file') assert.ok(!calls.includes('analyze_reference_audio'));
  });
}

test('reference analysis blocks destructive switches, queues Save and does not start duplicate decoders', async t => {
  const { finish, writes, calls } = desktop(t, 'analyze_reference_audio');
  const pending = state().pickAndLoadReferenceTrack();
  await tick();
  assert.equal(state().stemImports.length, 1);
  const duplicate = state().pickAndLoadReferenceTrack();
  const save = state().requestSaveProject();
  await tick();
  assert.equal(state().stemSaveQueued, true);
  assert.equal(await state().saveCurrentProject(true), false);
  await assert.rejects(state().moveWorkspaceBundle('Original.mono'), /import/i);
  await assert.rejects(state().openProjectBundle('Another.mono'), /import/i);
  assert.equal(calls.filter(cmd => cmd === 'analyze_reference_audio').length, 1);
  assert.equal(writes.length, 0);
  finish();
  await Promise.all([pending, duplicate]);
  assert.equal(await save, true);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].directories.audio, ['audio/ref.wav']);
  assert.equal(writes[0].referenceTrack.name, 'Ref.flac');
  assert.equal(writes[0].referenceTrack.gainOffsetDb, -1.8);
  assert.equal(state().stemImports.length, 0);
});

test('reference import gets its own undo even when a fader drag was active on completion', async t => {
  const { finish } = desktop(t, 'analyze_reference_audio');
  const pending = state().pickAndLoadReferenceTrack();
  await tick();
  state().beginHistoryTransaction('Trim vocal');
  state().updateTrack('trk_vox', { faderDb: -9 });
  finish();
  await tick();
  state().commitHistoryTransaction();
  await pending;
  assert.match(state().undoLabel ?? '', /Load Reference/);
  state().undo();
  assert.deepEqual(state().referenceTrack, oldReference);
  assert.equal(state().tracks.find(track => track.id === 'trk_vox')?.faderDb, -9);
  assert.equal(state().undoLabel, 'Trim vocal');
  state().redo();
  assert.equal(state().referenceTrack.filePath, 'audio/ref.wav');
});

for (const failure of ['dialog_pick_audio_file', 'analyze_reference_audio', 'bad response']) {
  test('a reference ' + failure + ' failure is visible, leaves the previous mix and allows retry', async t => {
    const { mock } = desktop(t);
    if (failure === 'bad response') mock.result.integrated_lufs = NaN;
    else mock.failure = failure;
    await state().pickAndLoadReferenceTrack();
    assert.match(state().toastMessage ?? '', /reference.*failed|could not load.*reference/i);
    assert.deepEqual(state().referenceTrack, oldReference);
    assert.equal(state().stemImports.length, 0);
    assert.equal(state().canUndo, false);
    mock.result.integrated_lufs = -12.2;
    mock.failure = '';
    await state().pickAndLoadReferenceTrack();
    assert.equal(state().referenceTrack.name, 'Ref.flac');
    assert.equal(state().referenceImportError, null);
  });
}

test('cancel and busy project states do not create or replace a reference file', async t => {
  const { mock, calls } = desktop(t);
  mock.source = '';
  await state().pickAndLoadReferenceTrack();
  mock.source = 'Ref.wav';
  const ready = state();
  for (const busy of [{savingProject: true}, {saveModalOpen:true}, {updatingNow:true}, {isRecording:true}]) {
    useDawStore.setState(busy);
    await state().pickAndLoadReferenceTrack();
    useDawStore.setState(ready, true);
  }
  assert.equal(calls.filter(c => c === 'dialog_pick_audio_file').length, 1);
  assert.ok(!calls.includes('analyze_reference_audio'));
  assert.deepEqual(state().referenceTrack, oldReference);
  assert.equal(state().canUndo, false);
});

test('the Master Rack keeps a failed load visible without a toast over the A/B controls', async t => {
  const { mock } = desktop(t);
  useDawStore.setState({ activeEditorTab: 'master', drawerOpen: true });
  mock.failure = 'analyze_reference_audio';
  await state().pickAndLoadReferenceTrack();
  assert.match(state().referenceImportError ?? '', /Media offline/);
  assert.equal(state().toastMessage, null);
  state().dismissReferenceError();
  assert.equal(state().referenceImportError, null);
  await state().pickAndLoadReferenceTrack();
  assert.ok(state().referenceImportError);
  state().importMonoBundleJson(state().exportMonoBundleJson('Other'));
  assert.equal(state().referenceImportError, null);
});
