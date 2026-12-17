import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import { engineBridge, type RestartBackup } from './tauriBridge';

const state = useDawStore.getState;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const first = { mode: 'first-save' as const, projectName: 'Recovered', targetParentDir: 'Studio/Projects' };
const revision = 'a'.repeat(64) + ':' + 'b'.repeat(64);
const saved = 'Studio/Projects/Recovered.mono';

function desktop(t: TestContext) {
  const original = state();
  useDawStore.setState({
    ...useDawStore.getInitialState(), workspaceModalOpen: true, hasUnsavedChanges: true,
    currentBundleDir: null, projectNamedByUser: false, tracks: createInitialTracks(),
    regions: [], sourceBeats: [], notebook: { sections: [], mixes: [], lyrics: 'New draft' },
  }, true);
  const doc = state().exportMonoBundleJson('Before update');
  doc.session.notebook = { sections: [], mixes: [], lyrics: 'Old draft' };
  const backup: RestartBackup = { project_json: JSON.stringify(doc), revision };
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  const calls: string[] = [];
  const writes: string[] = [];
  const cleared: string[] = [];
  const ipc = { held: '', failed: '', consent: true, active: backup as RestartBackup | null };
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { __TAURI_INTERNALS__: {
      async invoke(cmd: string, args: Record<string, unknown>) {
        calls.push(cmd);
        if (ipc.held === cmd) { ipc.held = ''; await held; }
        if (ipc.failed === cmd) { ipc.failed = ''; throw new Error('Disk full'); }
        switch (cmd) {
          case 'load_recovery_session': return ipc.active;
          case 'confirm_project_action': return ipc.consent;
          case 'workspace_status': return { projects_root: 'Studio', projects: [], templates: [] };
          case 'workspace_save_project_as':
          case 'save_project_bundle': {
            writes.push(JSON.parse(String(args.projectJson)).session.notebook.lyrics);
            if (cmd === 'save_project_bundle') {
              assert.equal(args.bundleDir, saved);
              assert.equal(args.expectedRevision, 'c'.repeat(64));
            }
            return { bundle_dir: saved, project_json: args.projectJson, manifest_revision: 'c'.repeat(64) };
          }
          case 'clear_recovery_session':
            if (ipc.active?.revision !== args.expectedRevision) return false;
            cleared.push(String(args.expectedRevision));
            ipc.active = null;
            return true;
        }
      },
    } },
  });
  t.mock.method(engineBridge, 'snapshotProjectPlugins', async (bundle: typeof doc) => bundle);
  t.after(async () => {
    finish();
    await tick();
    state().clearToast();
    Reflect.deleteProperty(globalThis, 'window');
    useDawStore.setState(original, true);
  });
  return { backup, ipc, calls, writes, cleared, finish, restore: () => state().openProjectFile(backup) };
}

test('malformed, cancelled or superseded restart backup cannot replace the new draft', async t => {
  const { backup, ipc, calls, cleared, restore } = desktop(t);
  const history = state().commandHistory;
  await assert.rejects(state().openProjectFile({ ...backup, project_json: '{' }), /parse/);
  assert.ok(!calls.includes('confirm_project_action'));
  ipc.consent = false;
  await restore();
  assert.ok(!calls.includes('load_recovery_session'));
  ipc.consent = true;
  ipc.active = { ...backup, revision: 'other window' };
  await assert.rejects(restore(), /backup changed/i);
  ipc.active = null;
  await assert.rejects(restore(), /backup changed/i);
  assert.equal(state().commandHistory, history);
  assert.equal(state().notebook.lyrics, 'New draft');
  assert.ok(state().hasUnsavedChanges && state().workspaceModalOpen);
  assert.equal(state().restartRevision, null);
  assert.deepEqual(cleared, []);
});

test('late approval cannot discard edits or authorize a subsequent unrelated first Save', async t => {
  const { ipc, finish, restore, calls, backup } = desktop(t);
  ipc.held = 'confirm_project_action';
  const opening = restore();
  await tick();
  assert.equal(state().savingProject, true);
  state().setLyrics('Actually, keep this one');
  finish();
  await assert.rejects(opening, /session changed/i);
  assert.equal(state().notebook.lyrics, 'Actually, keep this one');
  await state().confirmSaveProject(first);
  await state().requestSaveProject();
  assert.equal(ipc.active, backup);
  assert.ok(!calls.includes('clear_recovery_session'));
});

test('cancelled first Save, Save Copy and failed publication preserve the recovered draft for retry', async t => {
  const { ipc, writes, cleared, restore, backup } = desktop(t);
  await restore();
  assert.equal(state().restartRevision, revision);
  assert.equal(state().currentBundleDir, null);
  assert.ok(state().hasUnsavedChanges && !state().projectNamedByUser);
  assert.equal(await state().requestSaveProject(), false);
  state().closeSaveModal();
  await state().confirmSaveProject({ ...first, mode: 'save-copy' });
  ipc.failed = 'workspace_save_project_as';
  await assert.rejects(state().confirmSaveProject(first), /Disk full/);
  assert.deepEqual(cleared, []);
  assert.equal(ipc.active, backup);
  assert.ok(state().hasUnsavedChanges);
  await state().confirmSaveProject(first);
  assert.deepEqual(writes, ['Old draft', 'Old draft']);
  assert.deepEqual(cleared, [revision]);
  assert.equal(ipc.active, null);
  assert.equal(state().restartRevision, null);
});

test('first Save with newer edits keeps the backup until ordinary Save commits those edits', async t => {
  const { ipc, writes, cleared, restore, finish } = desktop(t);
  await restore();
  ipc.held = 'workspace_save_project_as';
  const firstSave = state().confirmSaveProject(first);
  await tick();
  state().setLyrics('New line during Save');
  finish();
  await firstSave;
  assert.ok(state().hasUnsavedChanges && state().projectNamedByUser);
  assert.equal(state().restartRevision, revision);
  ipc.failed = 'save_project_bundle';
  assert.equal(await state().requestSaveProject(), false);
  assert.deepEqual(cleared, []);
  assert.equal(await state().requestSaveProject(), true);
  assert.deepEqual(writes, ['Old draft', 'New line during Save']);
  assert.deepEqual(cleared, [revision]);
  assert.equal(state().restartRevision, null);
  assert.ok(!state().hasUnsavedChanges && !state().projectSaveError);
});

test('opening a different document, even the same JSON, does not inherit cleanup authority', async t => {
  const { ipc, backup, calls, restore } = desktop(t);
  await restore();
  await state().openProjectFile({ text: async () => backup.project_json });
  assert.equal(state().restartRevision, null);
  await state().confirmSaveProject(first);
  assert.ok(!calls.includes('clear_recovery_session'));
  assert.equal(ipc.active, backup);
});

test('a delayed cleanup never removes another window’s newer backup or marks a late edit saved', async t => {
  const { ipc, backup, cleared, restore, finish } = desktop(t);
  await restore();
  ipc.held = 'clear_recovery_session';
  const saving = state().confirmSaveProject(first);
  await tick();
  assert.equal(ipc.held, '');
  ipc.active = { ...backup, revision: 'another draft' };
  state().setLyrics('After the commit');
  useDawStore.setState({ hasUnsavedChanges: true });
  finish();
  await saving;
  assert.ok(state().hasUnsavedChanges);
  assert.equal(state().notebook.lyrics, 'After the commit');
  assert.equal(ipc.active?.revision, 'another draft');
  assert.deepEqual(cleared, []);
  assert.equal(state().restartRevision, null);
});

test('cleanup failure cannot turn a committed project into a failed Save; retry is safe', async t => {
  const { ipc, cleared, restore } = desktop(t);
  await restore();
  ipc.failed = 'clear_recovery_session';
  assert.equal(await state().confirmSaveProject(first), saved);
  assert.equal(state().currentBundleDir, saved);
  assert.equal(state().restartRevision, revision);
  assert.ok(!state().hasUnsavedChanges && !state().projectSaveError);
  assert.deepEqual(cleared, []);
  assert.equal(await state().requestSaveProject(), true);
  assert.deepEqual(cleared, [revision]);
});
