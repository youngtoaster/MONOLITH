import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import type { MonoProjectBundle, WorkspaceStatus, PluginInstance } from '../types/daw';

const state = useDawStore.getState;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const original = 'Studio/Projects/Original.mono';
const target = 'Studio/Templates/Vocals.mono';
const workspace: WorkspaceStatus = {
  needs_setup: false, projects_root: 'Studio', suggested_default: 'Studio',
  last_opened_bundle: original, bounces_dir: null, library_dir: null,
  projects: [], templates: [], custom_plugin_paths: [],
};

function studio(t: test.TestContext, delay = '', reject = '') {
  const calls: string[] = [];
  const templates: MonoProjectBundle[] = [];
  const saves: MonoProjectBundle[] = [];
  let finish!: () => void;
  const hold = new Promise<void>(resolve => { finish = resolve; });
  const tracks = createInitialTracks();
  const slot: PluginInstance = {
    id: 'vocal', kind: 'external', vendor: 'Mock', name: 'Test EQ', externalUid: 'test-eq',
    externalPath: 'Test.vst3', externalFormat: 'VST3', bypass: false, mode: 'Stereo',
    sidechainSourceId: null, params: {}, stateChunkB64: 'b2xk', externalParams: { 4: 0.2 },
  };
  tracks[0] = { ...tracks[0], inserts: [slot] };
  const summary = {
    bundle_dir: target, name: 'Vocals.mono', title: 'Vocals', is_template: true, bpm: 120,
    sample_rate: 48000, key_root: 'C', key_scale: 'Minor', track_count: tracks.length,
    region_count: 0, saved_at: '2026-10-31T00:00:00Z',
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { __TAURI_INTERNALS__: {
      async invoke(cmd: string, args: { spec: object; slotId: string; sourceBundleDir: string; templateName: string; projectJson: string; expectedRevision: string | null }) {
        calls.push(cmd);
        if (delay === cmd) { delay = ''; await hold; }
        if (reject === cmd) { reject = ''; throw new Error('Failed at ' + cmd); }
        switch (cmd) {
          case 'snapshot_external_plugin':
            assert.match(args.slotId, /^[a-f0-9-]+:vocal$/);
            return { ...args.spec, state_chunk_b64: 'bmV3', param_overrides: { 4: 0.85 } };
          case 'workspace_save_as_template':
            assert.equal(args.sourceBundleDir, original);
            assert.equal(args.expectedRevision, 'folder:opened');
            assert.equal(args.templateName, 'Vocals');
            templates.push(JSON.parse(args.projectJson));
            return summary;
          case 'save_project_bundle':
            saves.push(JSON.parse(args.projectJson));
            return { project_file: original, manifest_revision: 'b'.repeat(64) };
          case 'workspace_status': return { ...workspace, templates: templates.length ? [summary] : [] };
        }
      },
    } },
  });
  useDawStore.setState({
    ...useDawStore.getInitialState(), currentBundleDir: original, currentDocumentRevision: 'folder:opened', projectNamedByUser: true, workspace,
    hasUnsavedChanges: true, projectSaveError: 'Unresolved save error', tracks, regions: [], projectTitle: 'Original',
    notebook: { sections: [], mixes: [], lyrics: 'First chorus' },
  }, true);
  t.after(async () => {
    finish(); await tick(); state().clearToast(); Reflect.deleteProperty(globalThis, 'window');
  });
  return { calls, templates, saves, finish };
}

test('template captures live plug-in state but never masquerades as saving the original', async t => {
  const { templates, saves } = studio(t);
  await state().saveProjectAsTemplate('  Vocals  ');
  assert.equal(templates.length, 1);
  const insert = templates[0].tracks[0].inserts[0];
  assert.equal(insert.stateChunkB64, 'bmV3');
  assert.deepEqual(insert.externalParams, { 4: 0.85 });
  assert.equal(state().tracks[0].inserts[0].stateChunkB64, 'b2xk');
  assert.equal(state().projectTitle, 'Original');
  assert.equal(state().currentBundleDir, original);
  assert.equal(state().hasUnsavedChanges, true);
  assert.equal(state().projectSaveError, 'Unresolved save error');
  assert.equal(state().workspace?.last_opened_bundle, original);
  assert.equal(state().workspace?.templates[0].bundle_dir, target);
  assert.equal(saves.length, 0);
});

test('template capture locks project files and queues later edits for their own save', async t => {
  const { templates, saves, finish, calls } = studio(t, 'snapshot_external_plugin');
  const template = state().saveProjectAsTemplate('Vocals');
  await tick();
  assert.equal(state().savingProject, true);
  await assert.rejects(state().moveWorkspaceBundle(original), /saving/i);
  await assert.rejects(state().openProjectBundle('Other.mono'), /saving/i);
  state().setLyrics('New chorus');
  const save = state().requestSaveProject();
  await tick();
  assert.deepEqual(calls, ['snapshot_external_plugin']);
  finish();
  await template;
  assert.ok(await save);
  assert.equal(templates[0].session.notebook?.lyrics, 'First chorus');
  assert.equal(saves[0].session.notebook?.lyrics, 'New chorus');
  assert.equal(state().savingProject, false);
});

test('a session replaced during template capture never writes the old project under the new source', async t => {
  const { templates, finish } = studio(t, 'snapshot_external_plugin');
  const template = state().saveProjectAsTemplate('Vocals');
  await tick();
  assert.ok(state().importMonoBundleJson(state().exportMonoBundleJson('Other')).ok);
  useDawStore.setState({ currentBundleDir: 'Other.mono', hasUnsavedChanges: true });
  state().showToast('Other project');
  finish();
  await assert.rejects(template, /session changed/i);
  assert.equal(state().toastMessage, 'Other project');
  assert.equal(templates.length, 0);
});

for (const failed of ['snapshot_external_plugin', 'workspace_save_as_template']) {
  test('failed ' + failed + ' keeps original errors and allows retry', async t => {
    const { templates } = studio(t, '', failed);
    await assert.rejects(state().saveProjectAsTemplate('Vocals'), new RegExp(failed));
    assert.equal(templates.length, 0);
    assert.equal(state().projectSaveError, 'Unresolved save error');
    assert.equal(state().savingProject, false);
    await state().saveProjectAsTemplate('Vocals');
    assert.equal(templates.length, 1);
  });
}

test('a refresh failure does not hide a committed template or prompt a duplicate save', async t => {
  const { templates } = studio(t, '', 'workspace_status');
  await state().saveProjectAsTemplate('Vocals');
  await tick();
  assert.equal(templates.length, 1);
  assert.equal(state().workspace?.templates[0].bundle_dir, target);
  assert.match(state().toastMessage ?? '', /saved template/i);
});
