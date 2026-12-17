import test from 'node:test';
import assert from 'node:assert/strict';
import { useDawStore } from '../store/useDawStore';
import type { WorkspaceStatus } from '../types/daw';

const state = useDawStore.getState;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const source = 'Studio/Projects/Source.mono';
const template = 'Studio/Templates/Lead.mono';
const receipt = 'a'.repeat(64) + ':' + 'b'.repeat(64);
const destination = 'Studio/Projects/Copy 2.mono';
const create = () => state().createProjectFromTemplate(template, 'Copy');

function desktop(t: test.TestContext, options: { hold?: string; reject?: string; cancel?: boolean; malformed?: boolean; invalidSource?: boolean; alias?: boolean } = {}) {
  const workspace: WorkspaceStatus = {
    needs_setup: false, projects_root: 'Studio', suggested_default: 'Studio',
    last_opened_bundle: source, bounces_dir: null, library_dir: null,
    projects: [], templates: [], custom_plugin_paths: [],
  };
  const calls: string[] = [];
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  let deferred = false;
  let activeAtAcceptance: string | null = null;
  let published: string | null = null;
  let savedLyrics: string | null = null;
  useDawStore.setState({
    ...useDawStore.getInitialState(), currentBundleDir: source, projectNamedByUser: true, workspace,
    workspaceModalOpen: true, hasUnsavedChanges: true, projectTitle: 'Source',
    notebook: { sections: [], mixes: [], lyrics: 'Latest line' },
  }, true);
  const copy = state().exportMonoBundleJson('Copy 2');
  copy.session.notebook = { sections: [], mixes: [], lyrics: 'Template chorus' };
  const malformed = JSON.stringify({ ...copy, session: { ...copy.session, keyRoot: {} } });
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { __TAURI_INTERNALS__: {
      async invoke(cmd: string, args: { deferActivation?: boolean; bundleDir: string; templateBundleDir: string; expectedTemplateRevision?: string; projectJson: string }) {
        calls.push(cmd);
        if (cmd === options.hold) { options.hold = ''; await held; }
        if (cmd === options.reject) { options.reject = ''; throw new Error('Failed at ' + cmd); }
        switch (cmd) {
          case 'load_project_bundle':
            assert.equal(args.bundleDir, template);
            assert.equal(args.deferActivation, true);
            return {
              bundle_dir: options.alias ? source : template, manifest_revision: receipt,
              project_json: options.invalidSource ? malformed : JSON.stringify(copy),
            };
          case 'confirm_project_action': return !options.cancel;
          case 'workspace_create_project':
            deferred = args.deferActivation === true;
            assert.equal(args.templateBundleDir, template);
            assert.equal(args.expectedTemplateRevision, receipt);
            published = destination;
            return { bundle_dir: destination, manifest_revision: 'b'.repeat(64), project_json: options.malformed ? malformed : JSON.stringify(copy) };
          case 'workspace_record_created_project':
            activeAtAcceptance = state().currentBundleDir;
            assert.equal(args.bundleDir, destination);
            return;
          case 'save_project_bundle':
            assert.equal(args.bundleDir, source);
            savedLyrics = JSON.parse(args.projectJson).session.notebook.lyrics;
            return { project_file: source + '/source.monolith', manifest_revision: receipt };
          case 'workspace_status': return { ...workspace, last_opened_bundle: activeAtAcceptance ?? source };
        }
      },
    } },
  });
  t.after(async () => {
    finish(); await tick(); state().clearToast(); Reflect.deleteProperty(globalThis, 'window');
  });
  return {
    calls, finish, deferred: () => deferred, accepted: () => activeAtAcceptance,
    published: () => published, savedLyrics: () => savedLyrics,
    untouched: () => {
      assert.equal(activeAtAcceptance, null);
      assert.ok(!calls.includes('clear_recovery_session'));
      assert.ok(!calls.includes('workspace_record_created_project'));
    },
  };
}

test('cancel or newer edits during permission keep the existing song and do not create a project', async t => {
  const options = { cancel: true, hold: '' };
  const { calls, finish, untouched } = desktop(t, options);
  await create();
  options.cancel = false;
  options.hold = 'confirm_project_action';
  const pending = create();
  await tick();
  state().setLyrics('New edit during confirmation');
  finish();
  await pending;
  assert.deepEqual(calls, ['load_project_bundle', 'confirm_project_action', 'load_project_bundle', 'confirm_project_action']);
  assert.equal(state().notebook.lyrics, 'New edit during confirmation');
  assert.equal(state().hasUnsavedChanges, true);
  untouched();
});

test('a malformed template or a different on-disk folder is rejected before prompting or creating', async t => {
  const options = { invalidSource: true, alias: false };
  const { calls, untouched } = desktop(t, options);
  await assert.rejects(create(), /Cannot use this template.*restore a valid copy.*Invalid MONOLITH manifest/);
  options.invalidSource = false;
  options.alias = true;
  await assert.rejects(create(), /Cannot use this template.*verify the selected template folder/);
  assert.deepEqual(calls, ['load_project_bundle', 'load_project_bundle']);
  assert.equal(state().currentBundleDir, source);
  assert.equal(state().notebook.lyrics, 'Latest line');
  assert.equal(state().workspaceModalOpen, true);
  assert.equal(state().hasUnsavedChanges, true);
  assert.equal(state().savingProject, false);
  untouched();
});

test('edits during a deferred template read never reach the discard prompt or writer', async t => {
  const { calls, finish, untouched } = desktop(t, { hold: 'load_project_bundle' });
  const pending = create();
  await tick();
  state().setLyrics('New line during preflight');
  finish();
  await pending;
  assert.deepEqual(calls, ['load_project_bundle']);
  assert.equal(state().notebook.lyrics, 'New line during preflight');
  assert.equal(state().hasUnsavedChanges, true);
  assert.equal(state().savingProject, false);
  untouched();
});

for (const change of ['lyrics', 'other song', 'recording']) {
  test('late template copy cannot replace ' + change + ' or change Resume project', async t => {
    const { finish, untouched, deferred, published } = desktop(t, { hold: 'workspace_create_project' });
    const pending = create();
    await tick();
    if (change === 'lyrics') state().setLyrics('Just written');
    if (change === 'other song') {
      assert.ok(state().importMonoBundleJson(state().exportMonoBundleJson('Other')).ok);
      useDawStore.setState({ currentBundleDir: 'Other.mono', hasUnsavedChanges: true });
      state().showToast('Other active');
    }
    if (change === 'recording') useDawStore.setState({ isRecording: true });
    finish();
    await pending;
    assert.equal(deferred(), true);
    assert.equal(published(), destination);
    assert.equal(state().workspace?.last_opened_bundle, source);
    assert.equal(state().currentBundleDir, change === 'other song' ? 'Other.mono' : source);
    assert.equal(state().hasUnsavedChanges, true);
    assert.equal(state().savingProject, false);
    if (change === 'lyrics') assert.equal(state().notebook.lyrics, 'Just written');
    if (change === 'other song') assert.equal(state().toastMessage, 'Other active');
    untouched();
  });
}

test('a Save already in flight prevents a template check or discard prompt', async t => {
  const { calls, finish, untouched, savedLyrics } = desktop(t, { hold: 'save_project_bundle' });
  const save = state().requestSaveProject();
  await tick();
  await assert.rejects(create(), /finish saving/);
  finish();
  assert.equal(await save, true);
  assert.equal(savedLyrics(), 'Latest line');
  assert.equal(state().currentBundleDir, source);
  assert.deepEqual(calls, ['save_project_bundle', 'workspace_status']);
  untouched();
});

for (const stage of ['confirm_project_action', 'workspace_create_project']) {
  test('a Save queued during ' + stage + ' keeps the source active and writes its newest edits', async t => {
    const { calls, finish, untouched, published, savedLyrics } = desktop(t, { hold: stage });
    const pending = create();
    await tick();
    assert.ok(calls.includes(stage));
    const save = state().requestSaveProject();
    assert.ok(!calls.includes('save_project_bundle'));
    finish();
    await pending;
    assert.equal(await save, true);
    assert.equal(savedLyrics(), 'Latest line');
    assert.equal(state().currentBundleDir, source);
    assert.equal(state().workspace?.last_opened_bundle, source);
    assert.equal(state().hasUnsavedChanges, false);
    assert.equal(state().savingProject, false);
    assert.equal(published(), stage === 'workspace_create_project' ? destination : null);
    untouched();
  });
}

test('a successful numbered project is accepted only after import and while the source is protected', async t => {
  const { finish, accepted, deferred } = desktop(t, { hold: 'workspace_create_project' });
  const pending = create();
  await tick();
  assert.equal(state().savingProject, true);
  await assert.rejects(state().moveWorkspaceBundle(source), /saving/i);
  await assert.rejects(state().openProjectBundle('Other.mono'), /saving/i);
  finish();
  await pending;
  await tick();
  assert.equal(deferred(), true);
  assert.equal(accepted(), destination);
  assert.equal(state().currentBundleDir, destination);
  assert.equal(state().currentDocumentRevision, 'b'.repeat(64));
  assert.equal(state().workspace?.last_opened_bundle, destination);
  assert.equal(state().projectTitle, 'Copy 2');
  assert.equal(state().notebook.lyrics, 'Template chorus');
  assert.equal(state().hasUnsavedChanges, false);
  assert.equal(state().workspaceModalOpen, false);
  assert.equal(state().savingProject, false);
});

test('invalid creation result cannot clear recovery or affect Resume project', async t => {
  const { untouched } = desktop(t, { malformed: true });
  await assert.rejects(create(), /Unsupported|invalid|parse/i);
  assert.equal(state().currentBundleDir, source);
  assert.equal(state().hasUnsavedChanges, true);
  untouched();
});

test('a failed worker releases the lock for an immediate retry', async t => {
  const { accepted, untouched } = desktop(t, { reject: 'workspace_create_project' });
  await assert.rejects(create(), /workspace_create_project/);
  assert.equal(state().savingProject, false);
  untouched();
  await create();
  assert.equal(accepted(), destination);
});

test('a failed workspace refresh never turns an accepted creation into a retry', async t => {
  const { accepted } = desktop(t, { reject: 'workspace_status' });
  await create();
  assert.equal(accepted(), destination);
  assert.equal(state().currentBundleDir, destination);
  assert.equal(state().hasUnsavedChanges, false);
});
