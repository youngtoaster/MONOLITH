import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import { engineBridge } from './tauriBridge';
import type { MonoProjectBundle, WorkspaceStatus } from '../types/daw';

const state = useDawStore.getState;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const old = 'Studio/Projects/Old.mono';
const renamed = 'Studio/Projects/New.mono';
const workspace: WorkspaceStatus = {
  needs_setup: false, projects_root: 'Studio', suggested_default: 'Studio',
  last_opened_bundle: null, bounces_dir: null, library_dir: null,
  projects: [], templates: [], custom_plugin_paths: [],
};
const name = { mode: 'save-as' as const, projectName: 'New', targetParentDir: 'Studio/Projects' };

function desktop(t: test.TestContext, delay = '', failure = '') {
  const writes: string[][] = [];
  const expected: (string | null)[] = [];
  const receipt = (version: number) => version.toString(16).padStart(64, '0');
  const order: string[] = [];
  let finish!: () => void;
  const hold = new Promise<void>(resolve => { finish = resolve; });
  const step = async (stage: string) => {
    order.push(stage);
    if (stage === delay) { delay = ''; await hold; }
    if (stage === failure) { failure = ''; throw new Error('Disk full at ' + stage); }
  };
  t.mock.method(engineBridge, 'snapshotProjectPlugins', async (bundle: MonoProjectBundle) => {
    await step('snapshot');
    return bundle;
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { __TAURI_INTERNALS__: {
      async invoke(cmd: string, args: { bundleDir: string; projectJson: string; sourceBundleDir: string; expectedRevision: string | null }) {
        switch (cmd) {
          case 'workspace_status': await step('workspace'); return workspace;
          case 'load_project_bundle':
            return { bundle_dir: old, project_json: JSON.stringify(state().exportMonoBundleJson('Old')), manifest_revision: receipt(0) };
          case 'workspace_save_project_as': {
            expected.push(args.expectedRevision);
            await step('rename');
            writes.push([renamed, JSON.parse(args.projectJson).session.notebook.lyrics]);
            return { bundle_dir: renamed, project_json: args.projectJson, manifest_revision: receipt(writes.length) };
          }
          case 'save_project_bundle': {
            expected.push(args.expectedRevision);
            await step('write');
            writes.push([args.bundleDir, JSON.parse(args.projectJson).session.notebook.lyrics]);
            return { project_file: args.bundleDir, manifest_revision: receipt(writes.length) };
          }
        }
      },
    } },
  });
  useDawStore.setState({
    ...useDawStore.getInitialState(), currentBundleDir: old, currentDocumentRevision: receipt(0), projectNamedByUser: true, workspace,
    hasUnsavedChanges: true, tracks: createInitialTracks(), regions: [], projectTitle: 'Old',
    notebook: { sections: [], mixes: [], lyrics: 'Verse 1' },
  }, true);
  t.after(async () => {
    finish(); await tick(); state().clearToast(); Reflect.deleteProperty(globalThis, 'window');
  });
  return { finish, writes, order, expected, receipt };
}

for (const delay of ['snapshot', 'write']) {
  test('a delayed ' + delay + ' cannot overwrite a newer Ctrl+S', async t => {
    const { finish, writes } = desktop(t, delay);
    const a = state().requestSaveProject();
    await tick();
    state().setLyrics('Verse 2');
    const b = state().requestSaveProject();
    await tick();
    finish();
    assert.deepEqual(await Promise.all([a, b]), [true, true]);
    assert.deepEqual(writes, [[old, 'Verse 1'], [old, 'Verse 2']]);
    assert.equal(state().hasUnsavedChanges, false);
  });
}

test('new edits made during a save stay dirty and the notification does not claim they were saved', async t => {
  const { finish, writes } = desktop(t, 'write');
  const save = state().requestSaveProject();
  await tick();
  state().setLyrics('New lyric while writing');
  finish();
  assert.equal(await save, true);
  assert.deepEqual(writes, [[old, 'Verse 1']]);
  assert.equal(state().hasUnsavedChanges, true);
  assert.match(state().toastMessage ?? '', /newer edits|still unsaved/i);
});

test('Save As waits for an earlier save and later saves use the newly active bundle', async t => {
  const { finish, writes } = desktop(t, 'snapshot');
  const a = state().requestSaveProject();
  await tick();
  state().setLyrics('Verse 2');
  const b = state().confirmSaveProject(name);
  const c = state().requestSaveProject();
  await tick();
  finish();
  assert.deepEqual(await Promise.all([a, b, c]), [true, renamed, true]);
  assert.deepEqual(writes, [[old, 'Verse 1'], [renamed, 'Verse 2'], [renamed, 'Verse 2']]);
  assert.equal(state().currentBundleDir, renamed);
});

test('a replacement session cannot inherit a pending save or receive an old completion toast', async t => {
  const { finish, writes } = desktop(t, 'snapshot');
  const a = state().requestSaveProject();
  await tick();
  const b = state().requestSaveProject();
  assert.ok(state().importMonoBundleJson(state().exportMonoBundleJson('Other song')).ok);
  useDawStore.setState({ currentBundleDir: 'Other.mono', hasUnsavedChanges: true });
  state().showToast('Opened other song');
  finish();
  assert.deepEqual(await Promise.all([a, b]), [false, false]);
  assert.deepEqual(writes, []);
  assert.equal(state().currentBundleDir, 'Other.mono');
  assert.equal(state().hasUnsavedChanges, true);
  assert.equal(state().toastMessage, 'Opened other song');
});

test('a stale Save As completion never reactivates its project over a different document', async t => {
  const { finish } = desktop(t, 'rename');
  const as = state().confirmSaveProject(name);
  await tick();
  assert.ok(state().importMonoBundleJson(state().exportMonoBundleJson('Other song')).ok);
  useDawStore.setState({ currentBundleDir: 'Other.mono', hasUnsavedChanges: true });
  state().showToast('Opened other song');
  finish();
  await assert.rejects(as, /session changed|project changed/i);
  assert.equal(state().currentBundleDir, 'Other.mono');
  assert.equal(state().projectTitle, 'Other song');
  assert.equal(state().hasUnsavedChanges, true);
  assert.equal(state().toastMessage, 'Opened other song');
});

for (const failure of ['snapshot', 'write']) {
  test('a failed ' + failure + ' reports the error, keeps the project dirty and allows a clean retry', async t => {
    const { writes } = desktop(t, '', failure);
    assert.equal(await state().requestSaveProject(), false);
    assert.match(state().toastMessage ?? '', /Disk full/);
    assert.equal(state().hasUnsavedChanges, true);
    assert.deepEqual(writes, []);
    assert.equal(await state().requestSaveProject(), true);
    assert.deepEqual(writes, [[old, 'Verse 1']]);
    assert.equal(state().hasUnsavedChanges, false);
  });
}

test('a failed project-list refresh cannot turn a committed save into a failed save', async t => {
  const { writes } = desktop(t, '', 'workspace');
  assert.equal(await state().requestSaveProject(), true);
  assert.deepEqual(writes, [[old, 'Verse 1']]);
  assert.equal(state().hasUnsavedChanges, false);
});

for (const silentFirst of [false, true]) {
  const label = silentFirst ? 'silent then manual' : 'manual then silent';
  test(label + ' saves commit in request order and keep the latest edit', async t => {
    const { finish, writes } = desktop(t, 'snapshot');
    const first = state().saveCurrentProject(silentFirst);
    await tick();
    assert.equal(state().savingProject, true);
    state().setLyrics('Verse 2');
    const second = state().saveCurrentProject(!silentFirst);
    await tick();
    assert.deepEqual(writes, []);
    finish();
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.deepEqual(writes, [[old, 'Verse 1'], [old, 'Verse 2']]);
    assert.equal(state().savingProject, false);
    assert.equal(state().hasUnsavedChanges, false);
  });

  test(label + ' saves recover when the first write fails with the next already queued', async t => {
    const { finish, writes } = desktop(t, 'write', 'write');
    const first = state().saveCurrentProject(silentFirst);
    await tick();
    state().setLyrics('Verse 2');
    const second = state().saveCurrentProject(!silentFirst);
    finish();
    assert.deepEqual(await Promise.all([first, second]), [false, true]);
    assert.deepEqual(writes, [[old, 'Verse 2']]);
    assert.equal(state().savingProject, false);
    assert.equal(state().hasUnsavedChanges, false);
  });
}

test('a rejected Save As leaves the original target active for a queued retry', async t => {
  const { finish, writes } = desktop(t, 'rename', 'rename');
  const failed = assert.rejects(state().confirmSaveProject(name), /Disk full/);
  await tick();
  state().setLyrics('Keep this edit');
  const retry = state().requestSaveProject();
  finish();
  await failed;
  assert.equal(await retry, true);
  assert.equal(state().currentBundleDir, old);
  assert.deepEqual(writes, [[old, 'Keep this edit']]);
});

test('saving a copy leaves subsequent silent saves on the active project', async t => {
  const { finish, writes } = desktop(t, 'rename');
  const copy = state().confirmSaveProject({ ...name, mode: 'save-copy' });
  await tick();
  state().setLyrics('Only change the active project');
  const next = state().saveCurrentProject(true);
  finish();
  assert.deepEqual(await Promise.all([copy, next]), [renamed, true]);
  assert.equal(state().currentBundleDir, old);
  assert.deepEqual(writes, [[renamed, 'Verse 1'], [old, 'Only change the active project']]);
});

test('an uninterruptible write does not mark a replacement session as saved', async t => {
  const { finish, writes } = desktop(t, 'write');
  const pending = state().saveCurrentProject(true);
  await tick();
  assert.ok(state().importMonoBundleJson(state().exportMonoBundleJson('Reopened from disk')).ok);
  // Same path, different in-memory document.
  useDawStore.setState({ hasUnsavedChanges: true });
  finish();
  assert.equal(await pending, false);
  assert.deepEqual(writes, [[old, 'Verse 1']]);
  assert.equal(state().projectTitle, 'Reopened from disk');
  assert.equal(state().hasUnsavedChanges, true);
});

test('project switch, deletion and restart are blocked during a write without blocking a later save', async t => {
  const { finish } = desktop(t, 'write');
  const pending = state().requestSaveProject();
  await tick();
  await assert.rejects(state().openProjectBundle('Different.mono'), /saving/i);
  await assert.rejects(state().moveWorkspaceBundle(old), /saving/i);
  state().setWorkspaceModalOpen(true, 'hub');
  assert.equal(state().workspaceModalOpen, false);
  useDawStore.setState({ updateInfo: {
    ...useDawStore.getInitialState().updateInfo!, update_available: true, installer_url: 'https://example.invalid/setup.exe',
  } });
  const install = t.mock.method(engineBridge, 'downloadAndInstallUpdate', async () => {});
  await state().installAvailableUpdate();
  assert.equal(install.mock.callCount(), 0);
  assert.match(state().updateError ?? '', /saving/i);
  finish();
  assert.equal(await pending, true);
  assert.equal(await state().requestSaveProject(), true);
});

test('a pending first-save lookup cannot open a naming dialog on another song', async t => {
  const { finish, writes } = desktop(t, 'workspace');
  useDawStore.setState({ workspace: null, currentBundleDir: null, projectNamedByUser: false });
  const pending = state().requestSaveProject();
  await tick();
  assert.ok(state().importMonoBundleJson(state().exportMonoBundleJson('Other')).ok);
  useDawStore.setState({ currentBundleDir: 'Other.mono', projectNamedByUser: true });
  finish();
  assert.equal(await pending, false);
  assert.equal(state().saveModalOpen, false);
  assert.deepEqual(writes, []);
});

test('a failed save stays visible after the toast expires without discarding new edits', async t => {
  desktop(t, '', 'write');
  assert.equal(await state().requestSaveProject(), false);
  state().clearToast();
  assert.match(state().projectSaveError ?? '', /Disk full/);
  state().setLyrics('Unfinished verse');
  state().showToast('Tempo changed');
  state().dismissProjectSaveError();
  assert.equal(state().toastMessage, 'Tempo changed');
  assert.equal(state().projectSaveError, null);
  assert.equal(state().hasUnsavedChanges, true);
  assert.equal(state().notebook.lyrics, 'Unfinished verse');
});

test('a backup copy cannot hide a failed original save but saving to a new active location can', async t => {
  desktop(t, '', 'snapshot');
  assert.equal(await state().saveCurrentProject(true), false);
  assert.match(state().projectSaveError ?? '', /Disk full/);
  await state().confirmSaveProject({ ...name, mode: 'save-copy' });
  assert.match(state().projectSaveError ?? '', /Disk full/);
  assert.equal(state().hasUnsavedChanges, true);
  await state().confirmSaveProject(name);
  assert.equal(state().projectSaveError, null);
  assert.equal(state().hasUnsavedChanges, false);
});

test('a replacement document does not inherit the old save error', async t => {
  desktop(t, '', 'write');
  assert.equal(await state().requestSaveProject(), false);
  assert.match(state().projectSaveError ?? '', /Disk full/);
  assert.ok(state().importMonoBundleJson(state().exportMonoBundleJson('New song')).ok);
  assert.equal(state().projectSaveError, null);
  assert.equal(state().toastMessage, null);
});

test('a successful silent retry does not resurrect an expired save warning', async t => {
  desktop(t, '', 'write');
  assert.equal(await state().requestSaveProject(), false);
  assert.match(state().projectSaveError ?? '', /Disk full/);
  assert.equal(await state().saveCurrentProject(true), true);
  assert.equal(state().projectSaveError, null);
  assert.equal(state().toastMessage, null);
});

for (const mode of ['save', 'save-as', 'save-copy'] as const) {
  test(mode + ' keeps its lyric as an Undo target even during a slow plug-in capture', async t => {
    const { finish, writes } = desktop(t, 'snapshot');
    t.mock.method(Date, 'now', () => 1200);
    state().setLyrics('Keep this line');
    const saving = mode === 'save' ? state().requestSaveProject() : state().confirmSaveProject({ ...name, mode });
    await tick();
    state().setLyrics('Keep this line, plus a new idea');
    finish();
    await saving;
    assert.equal(writes[0][1], 'Keep this line');
    assert.equal(state().hasUnsavedChanges, true);
    state().undo();
    assert.equal(state().notebook.lyrics, 'Keep this line');
    state().redo();
    assert.equal(state().notebook.lyrics, 'Keep this line, plus a new idea');
  });
}

test('a background autosave does not interrupt a line of typing', async t => {
  desktop(t);
  t.mock.method(Date, 'now', () => 1200);
  state().setLyrics('Keep this');
  assert.equal(await state().saveCurrentProject(true), true);
  state().setLyrics('Keep this line');
  state().undo();
  assert.equal(state().notebook.lyrics, 'Verse 1');
});

test('a tempo gesture after Ctrl+S cannot erase the just-saved tempo on one Undo', async t => {
  desktop(t);
  t.mock.method(Date, 'now', () => 1200);
  state().setBpm(135);
  assert.ok(await state().requestSaveProject());
  state().setBpm(138);
  state().undo();
  assert.equal(state().bpm, 135);
});

test('a loaded receipt advances for repeat Save and autosave but not for Save Copy', async t => {
  const { expected, receipt } = desktop(t);
  useDawStore.setState({ currentDocumentRevision: null });
  await state().openProjectBundle(old + '/old.monolith');
  assert.equal(state().currentBundleDir, old);
  assert.equal(state().currentDocumentRevision, receipt(0));
  state().setLyrics('Window A');
  assert.equal(await state().requestSaveProject(), true);
  assert.equal(state().currentDocumentRevision, receipt(1));
  await state().confirmSaveProject({ ...name, mode: 'save-copy' });
  assert.equal(state().currentDocumentRevision, receipt(1));
  state().setLyrics('Later');
  assert.equal(await state().saveCurrentProject(true), true);
  assert.equal(state().currentDocumentRevision, receipt(3));
  await state().confirmSaveProject(name);
  assert.equal(state().currentDocumentRevision, receipt(4));
  assert.equal(await state().requestSaveProject(), true);
  assert.deepEqual(expected, [0, 1, 1, 3, 4].map(receipt));
});

test('failed saves keep the accepted receipt even if a scan sees a newer document', async t => {
  const { expected, receipt } = desktop(t, '', 'write');
  state().setLyrics('Keep my line');
  assert.equal(await state().requestSaveProject(), false);
  assert.equal(state().currentDocumentRevision, receipt(0));
  assert.equal(state().hasUnsavedChanges, true);
  useDawStore.setState({ workspace: { ...workspace, projects: [{
    name: 'Old.mono', title: 'Old', bundle_dir: old, manifest_revision: receipt(99), is_template: false,
    track_count: 1, region_count: 0, bpm: 120, sample_rate: 48000, key_root: 'C', key_scale: 'Minor', saved_at: '',
  }] } });
  assert.equal(await state().requestSaveProject(), true);
  assert.deepEqual(expected, [receipt(0), receipt(0)]);
  assert.equal(state().currentDocumentRevision, receipt(1));
  assert.equal(state().notebook.lyrics, 'Keep my line');
});
