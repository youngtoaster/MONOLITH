import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import type { MonoProjectBundle } from '../types/daw';
import { readEditRecoveryPreference, writeEditRecoveryPreference } from './editRecovery';
import { engineBridge } from './tauriBridge';

const state = useDawStore.getState;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const old = 'Studio/Projects/Original.mono';
const recovered = 'Studio/Projects/Recovered.mono';

function desktop(t: test.TestContext, delay = '') {
  const prefs = new Map<string, string>();
  const calls: string[] = [];
  const copies: { sessionId: string; bundleDir: string; projectJson: string; expectedRevision: string | null }[] = [];
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const step = async (cmd: string) => {
    calls.push(cmd);
    if (cmd === delay) await gate;
  };
  const mock = { allow: true, fail: false, invalid: false, last: old, recents: [old] };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => prefs.get(key) ?? null,
    setItem: (key: string, value: string) => prefs.set(key, value),
  } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: {
    async invoke(cmd: string, args: typeof copies[number]) {
      await step(cmd);
      switch (cmd) {
        case 'save_edit_recovery':
          if (mock.fail) throw new Error('Recovery is full.');
          copies.push(args);
          return { id: String(copies.length), savedAt: 'Version ' + copies.length };
        case 'confirm_project_action': return mock.allow;
        case 'restore_edit_recovery':
          if (mock.fail) throw new Error('Damaged media');
          return { bundle_dir: recovered, manifest_revision: 'c'.repeat(64),
            project_json: mock.invalid ? 'bad' : JSON.stringify(state().exportMonoBundleJson('Recovered')) };
        case 'load_project_bundle': // Ordinary loads also change Recents, so must not run speculatively.
        case 'record_opened_edit_recovery':
          mock.last = args.bundleDir;
          mock.recents = [args.bundleDir, ...mock.recents.filter(path => path !== args.bundleDir)];
          if (cmd === 'load_project_bundle') return {
            bundle_dir: args.bundleDir, project_json: JSON.stringify(state().exportMonoBundleJson('Recovered')),
            manifest_revision: 'e'.repeat(64),
          };
          return;
        case 'workspace_save_project_as': return {
          bundle_dir: 'Studio/Projects/New.mono', project_json: args.projectJson, manifest_revision: 'f'.repeat(64),
        };
        case 'save_project_bundle': return { project_file: old, manifest_revision: 'd'.repeat(64) };
      }
    },
  } } });
  t.mock.method(engineBridge, 'snapshotProjectPlugins', async (bundle: MonoProjectBundle) => {
    await step('snapshot');
    return bundle;
  });
  useDawStore.setState({
    ...useDawStore.getInitialState(), currentBundleDir: old, currentDocumentRevision: 'folder:opened', projectNamedByUser: true,
    tracks: createInitialTracks(), regions: [], projectTitle: 'Original',
    notebook: { sections: [], mixes: [], lyrics: 'Verse 1' },
    refreshWorkspaceStatus: async () => {}, prepareSessionAudio: async () => {},
  }, true);
  assert.equal(state().importMonoBundleJson(state().exportMonoBundleJson()).ok, true);
  useDawStore.setState({ workspaceModalOpen: false, hasUnsavedChanges: true });
  // Exclude MIDI routing and playhead setup from the recovery assertions.
  calls.length = 0;
  t.after(async () => {
    finish();
    await tick();
    state().clearToast();
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'localStorage');
  });
  return { calls, copies, finish, mock };
}

test('recovery is off by default and only runs after a locally persisted opt-in', async t => {
  const { calls } = desktop(t);
  assert.equal(readEditRecoveryPreference(), false);
  assert.equal(await state().captureEditRecovery(true), null);
  assert.deepEqual(calls, []);
  state().setEditRecoveryEnabled(true);
  assert.equal(readEditRecoveryPreference(), true);
  state().setEditRecoveryEnabled(false);
  assert.equal(readEditRecoveryPreference(), false);
  Reflect.deleteProperty(globalThis, 'localStorage');
  assert.equal(writeEditRecoveryPreference(true), false);
  assert.equal(readEditRecoveryPreference(), false);
  state().setEditRecoveryEnabled(true);
  assert.equal(state().editRecoveryEnabled, false);
  assert.match(state().editRecoveryError ?? '', /preference/);
  assert.deepEqual(calls, []);
});

test('automatic recovery only copies changed edits and never performs Save or clears dirty state', async t => {
  const { copies, calls } = desktop(t);
  state().setEditRecoveryEnabled(true);
  await state().captureEditRecovery();
  assert.equal(state().lastEditRecoveryAt, 'Version 1');
  assert.equal(await state().captureEditRecovery(), null);
  state().setLyrics('New chorus');
  await state().captureEditRecovery();
  await state().captureEditRecovery(true);
  assert.deepEqual(copies.map(c => JSON.parse(c.projectJson).session.notebook.lyrics), ['Verse 1', 'New chorus', 'New chorus']);
  assert.deepEqual(new Set(copies.map(c => c.bundleDir)), new Set([old]));
  assert.deepEqual(new Set(copies.map(c => c.expectedRevision)), new Set(['folder:opened']));
  assert.equal(new Set(copies.map(c => c.sessionId)).size, 1);
  assert.match(copies[0].sessionId, /^[a-f0-9]{32}$/);
  assert.equal(state().currentBundleDir, old);
  assert.equal(state().hasUnsavedChanges, true);
  assert.equal(state().canUndo, true);
  assert.ok(calls.every(cmd => cmd === 'snapshot' || cmd === 'save_edit_recovery'));
});

test('recovery skips playback, recording, imports, saves, setup, active gestures and clean sessions', async t => {
  const { calls } = desktop(t);
  state().setEditRecoveryEnabled(true);
  const ready = state();
  for (const block of [
    { isPlaying: true }, { isRecording: true }, { recordingFailure: 'Recorder disconnected' },
    { savingProject: true }, { updatingNow: true }, { saveModalOpen: true },
    { sessionAudio: { phase: 'preparing', started: Date.now() } }, { stemImports: [{}] },
    { workspaceModalOpen: true }, { hasUnsavedChanges: false },
  ]) {
    useDawStore.setState(block as Partial<typeof ready>);
    assert.equal(await state().captureEditRecovery(), null);
    useDawStore.setState(ready, true);
  }
  state().beginHistoryTransaction('Trim');
  assert.equal(await state().captureEditRecovery(), null);
  state().commitHistoryTransaction();
  assert.deepEqual(calls, []);
  useDawStore.setState({ workspaceModalOpen: true });
  assert.ok(await state().captureEditRecovery(true));
});

for (const change of ['disable and re-enable', 'same-path reopen', 'new edits', 'playback']) {
  test('a slow plug-in snapshot is discarded after ' + change, async t => {
    const { copies, finish } = desktop(t, 'snapshot');
    state().setEditRecoveryEnabled(true);
    const pending = state().captureEditRecovery();
    await tick();
    assert.equal(state().editRecoveryBusy, true);
    assert.equal(await state().captureEditRecovery(true), null);
    if (change === 'disable and re-enable') {
      state().setEditRecoveryEnabled(false); state().setEditRecoveryEnabled(true);
    } else if (change === 'same-path reopen') {
      state().importMonoBundleJson(state().exportMonoBundleJson());
    } else if (change === 'new edits') state().setLyrics('Now different');
    else useDawStore.setState({ isPlaying: true });
    finish();
    assert.equal(await pending, null);
    assert.equal(state().editRecoveryBusy, false);
    assert.equal(copies.length, 0);
  });
}

test('a full recovery folder never clears edits and does not poison retries', async t => {
  const { mock, copies } = desktop(t);
  state().setEditRecoveryEnabled(true);
  mock.fail = true;
  assert.equal(await state().captureEditRecovery(), null);
  assert.match(state().editRecoveryError ?? '', /full/);
  assert.equal(state().hasUnsavedChanges, true);
  assert.equal(state().projectSaveError, null);
  mock.fail = false;
  await state().captureEditRecovery();
  assert.equal(copies.length, 1);
  assert.equal(state().editRecoveryError, null);
});

test('manual Save does not wait on the recovery media worker or lose newer edits', async t => {
  const { finish, copies } = desktop(t, 'save_edit_recovery');
  state().setEditRecoveryEnabled(true);
  const pending = state().captureEditRecovery();
  await tick();
  state().setLyrics('Manual save');
  assert.equal(await state().requestSaveProject(), true);
  assert.equal(state().hasUnsavedChanges, false);
  finish();
  await pending;
  assert.equal(JSON.parse(copies[0].projectJson).session.notebook.lyrics, 'Verse 1');
  assert.equal(state().notebook.lyrics, 'Manual save');
  assert.equal(state().hasUnsavedChanges, false);
});

test('reopen and Save As cannot rotate recovery copies from the previous project identity', async t => {
  const { copies } = desktop(t);
  state().setEditRecoveryEnabled(true);
  await state().captureEditRecovery();
  state().importMonoBundleJson(state().exportMonoBundleJson());
  useDawStore.setState({ hasUnsavedChanges: true });
  await state().captureEditRecovery();
  await state().confirmSaveProject({ mode: 'save-as', projectName: 'New', targetParentDir: 'Studio/Projects' });
  assert.equal(state().lastEditRecoveryAt, null);
  useDawStore.setState({ hasUnsavedChanges: true });
  await state().captureEditRecovery(true);
  assert.equal(new Set(copies.map(c => c.sessionId)).size, 3);
  assert.equal(copies[2].bundleDir, 'Studio/Projects/New.mono');
  assert.equal(copies[2].expectedRevision, 'f'.repeat(64));
});

test('opening a recovery copy honors cancel and opens a new project only after confirmation', async t => {
  const { mock, calls } = desktop(t);
  mock.allow = false;
  await state().restoreEditRecovery('one');
  assert.deepEqual(calls, ['confirm_project_action']);
  assert.deepEqual([mock.last, mock.recents], [old, [old]]);
  assert.equal(state().currentBundleDir, old);
  assert.equal(state().hasUnsavedChanges, true);
  mock.allow = true;
  await state().restoreEditRecovery('one');
  assert.equal(state().projectTitle, 'Recovered');
  assert.equal(state().currentBundleDir, recovered);
  assert.equal(state().currentDocumentRevision, 'c'.repeat(64));
  assert.deepEqual([mock.last, mock.recents], [recovered, [recovered, old]]);
  assert.equal(calls.filter(cmd => cmd === 'record_opened_edit_recovery').length, 1);
  assert.ok(!calls.includes('load_project_bundle'));
  assert.equal(state().hasUnsavedChanges, false);
  assert.equal(state().editRecoveryBusy, false);
  assert.ok(!calls.includes('save_project_bundle') && !calls.includes('remove_edit_recovery'));
});

for (const stage of ['confirm_project_action', 'restore_edit_recovery']) {
  test('edits made during ' + stage + ' stay open even with a pending recovery', async t => {
    const { finish, mock } = desktop(t, stage);
    const pending = state().restoreEditRecovery('one');
    await tick();
    await assert.rejects(state().restoreEditRecovery('two'), /finish first/);
    state().setLyrics('Do not replace');
    finish();
    await pending;
    assert.equal(state().notebook.lyrics, 'Do not replace');
    assert.deepEqual([mock.last, mock.recents], [old, [old]]);
    assert.equal(state().currentBundleDir, old);
    assert.equal(state().hasUnsavedChanges, true);
    assert.equal(state().editRecoveryBusy, false);
  });
}

test('failed or invalid recovery cannot replace the last-opened project or register a Recent', async t => {
  const { mock } = desktop(t);
  mock.fail = true;
  await assert.rejects(state().restoreEditRecovery('damaged'), /Damaged media/);
  mock.fail = false;
  mock.invalid = true;
  await assert.rejects(state().restoreEditRecovery('invalid'), /parse JSON/);
  assert.deepEqual([mock.last, mock.recents], [old, [old]]);
  assert.equal(state().currentBundleDir, old);
  assert.equal(state().hasUnsavedChanges, true);
});

test('switching again during audio preparation does not register the previous recovery late', async t => {
  const { mock } = desktop(t);
  useDawStore.setState({ prepareSessionAudio: async () => {
    state().importMonoBundleJson(state().exportMonoBundleJson('Another song'));
    useDawStore.setState({ currentBundleDir: old });
  } });
  await state().restoreEditRecovery('one');
  assert.equal(state().projectTitle, 'Another song');
  assert.deepEqual([mock.last, mock.recents], [old, [old]]);
});
