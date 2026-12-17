import assert from 'node:assert/strict';
import test from 'node:test';
import { useDawStore } from '../store/useDawStore';
import type { WorkspaceBundleSummary, WorkspaceStatus } from '../types/daw';

const state = useDawStore.getState;
const current = 'C:/Studio/Projects/Current.mono';
const item = (bundle_dir: string, is_template = false): WorkspaceBundleSummary => ({
  bundle_dir, is_template, name: bundle_dir.split('/').at(-1)!, title: 'Older take',
  bpm: 100, key_root: 'G', key_scale: 'Minor', sample_rate: 48000,
  track_count: 2, region_count: 1, saved_at: '2026-12-17', manifest_revision: 'a'.repeat(64),
});

function desktop(t: test.TestContext, row: WorkspaceBundleSummary, hold = false) {
  const calls: Record<string, string>[] = [];
  const workspace: WorkspaceStatus = {
    needs_setup: false, projects_root: 'C:\\Studio', suggested_default: 'C:\\Studio',
    last_opened_bundle: current, library_dir: null, bounces_dir: null, custom_plugin_paths: [],
    projects: row.is_template ? [] : [row], templates: row.is_template ? [row] : [],
  };
  useDawStore.setState({
    ...useDawStore.getInitialState(), currentBundleDir: current, workspace, workspaceModalOpen: true,
    hasUnsavedChanges: true, projectSaveError: 'Keep me', lastEditRecoveryAt: '2026-12-17T00:00:00Z',
  }, true);
  let finish!: () => void;
  const barrier = new Promise<void>(resolve => { finish = resolve; });
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { __TAURI_INTERNALS__: {
      async invoke(cmd: string, args: Record<string, string>) {
        if (cmd === 'load_project_bundle') {
          await barrier;
          throw new Error('Load rejected');
        }
        if (cmd === 'workspace_move_bundle') {
          calls.push(args);
          if (hold) await barrier;
          return 'C:/Studio/Projects/' + row.name;
        } else if (cmd === 'workspace_status') return {
          ...workspace, projects: calls[0]?.restore ? [{ ...row, bundle_dir: 'C:/Studio/Projects/' + row.name }] : [], templates: [],
        };
      },
    } },
  });
  t.after(() => { finish(); state().clearToast(); Reflect.deleteProperty(globalThis, 'window'); });
  return { calls, finish };
}

for (const path of [current, 'c:/studio/projects/CURRENT.mono/', '//?/C:/Studio/Projects/Current.mono',
  'C:/Studio/Projects/Current.mono/audio/wrong.mono', 'C:/Studio/Projects/../Elsewhere.mono',
  'C:/Studio/Projects/Unrelated', 'D:/Sessions/Foreign.mono']) {
  test('workspace removal refuses ' + path, async t => {
    const row = item(path);
    const { calls } = desktop(t, row);
    await assert.rejects(state().moveWorkspaceBundle(path, row));
    assert.deepEqual(calls, []);
    assert.equal(state().currentBundleDir, current);
    assert.equal(state().lastEditRecoveryAt, '2026-12-17T00:00:00Z');
    assert.equal(state().projectSaveError, 'Keep me');
  });
}

test('no path-only move, stale confirmation or missing native manifest receipt', async t => {
  const row = item('C:/Studio/Projects/Old.mono');
  const { calls } = desktop(t, row);
  await assert.rejects(state().moveWorkspaceBundle(row.bundle_dir));
  await assert.rejects(state().moveWorkspaceBundle(row.bundle_dir, { ...row }));
  const replacement = { ...row, manifest_revision: undefined };
  useDawStore.setState({ workspace: { ...state().workspace!, projects: [replacement] } });
  await assert.rejects(state().moveWorkspaceBundle(row.bundle_dir, row));
  await assert.rejects(state().moveWorkspaceBundle(row.bundle_dir, replacement));
  assert.deepEqual(calls, []);
});

for (const template of [false, true]) {
  test('confirmed inactive ' + (template ? 'template' : 'project') + ' is removed once without altering edits', async t => {
    const row = item('C:/Studio/' + (template ? 'Templates' : 'Projects') + '/Old.mono', template);
    const { calls, finish } = desktop(t, row, true);
    const pending = state().moveWorkspaceBundle(row.bundle_dir, row);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(calls, [{ bundleDir: row.bundle_dir, expectedRevision: row.manifest_revision, activeBundleDir: current, restore: false }]);
    await assert.rejects(state().moveWorkspaceBundle(row.bundle_dir, row));
    await assert.rejects(state().openProjectBundle(row.bundle_dir));
    finish();
    await pending;
    assert.equal(state().currentBundleDir, current);
    assert.equal(state().hasUnsavedChanges, true);
    assert.equal(state().lastEditRecoveryAt, '2026-12-17T00:00:00Z');
    assert.equal(state().projectSaveError, 'Keep me');
    assert.equal(state().savingProject, false);
    assert.equal(state().workspace!.projects.length + state().workspace!.templates.length, 0);
    assert.equal(calls.length, 1);
  });
}

test('a bundle still being opened cannot disappear underneath the file reader', async t => {
  const row = item('C:/Studio/Projects/Old.mono');
  const { calls, finish } = desktop(t, row);
  const loading = state().openProjectBundle(row.bundle_dir);
  await assert.rejects(state().moveWorkspaceBundle(row.bundle_dir, row));
  assert.deepEqual(calls, []);
  finish();
  await assert.rejects(loading, /Load rejected/);
  await state().moveWorkspaceBundle(row.bundle_dir, row);
  assert.equal(calls.length, 1);
});

test('only a valid Trash entry can be restored; the active session stays open', async t => {
  const row = item('C:/Studio/.monolith-trash-v1/Projects/' + '0'.repeat(32) + '/Song.mono');
  const { calls } = desktop(t, row);
  const fake = item('C:/Studio/.monolith-trash-v1/Projects/Notes/Song.mono');
  await assert.rejects(state().moveWorkspaceBundle(fake.bundle_dir, fake, 'restore'));
  await assert.rejects(state().moveWorkspaceBundle(row.bundle_dir, row, 'trash'));
  assert.deepEqual(calls, []);
  await state().moveWorkspaceBundle(row.bundle_dir, row, 'restore');
  assert.deepEqual(calls, [{ bundleDir: row.bundle_dir, expectedRevision: row.manifest_revision, activeBundleDir: current, restore: true }]);
  assert.equal(state().workspace?.projects[0].bundle_dir, 'C:/Studio/Projects/Song.mono');
  assert.equal(state().currentBundleDir, current);
  assert.equal(state().hasUnsavedChanges, true);
  assert.equal(state().projectSaveError, 'Keep me');
});
