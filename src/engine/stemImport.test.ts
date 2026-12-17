import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import type { WorkspaceStatus } from '../types/daw';

const state = useDawStore.getState;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function file(name: string) {
  return {
    title: name, wav_relative_path: 'audio/' + name, peak_relative_path: 'peaks/' + name + '.peak',
    duration_seconds: 2, detected_bpm: 120, sample_rate: 48000, peaks: [0.1, 0.8], transients: [0.5],
  };
}

const workspace: WorkspaceStatus = {
  needs_setup: false, projects_root: 'Studio', suggested_default: 'Studio',
  last_opened_bundle: null, bounces_dir: null, library_dir: null,
  projects: [], templates: [], custom_plugin_paths: [],
};

function desktop(t: test.TestContext, blocked = '') {
  let finish!: () => void;
  const hold = new Promise<void>(resolve => { finish = resolve; });
  const messages: string[] = [], calls: string[] = [], scratch: string[] = [], saves: string[][] = [];
  const activations: Array<[string, string | null]> = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { __TAURI_INTERNALS__: {
      async invoke(cmd: string, args: { sourcePath: string; message: string; projectJson: string; deferActivation?: boolean; bundleDir: string }) {
        if (cmd === blocked) await hold;
        switch (cmd) {
          case 'dialog_pick_audio_files': return ['Voice.wav'];
          case 'workspace_status': return workspace;
          case 'workspace_create_project':
            scratch.push(args.deferActivation ? 'deferred' : 'eager');
            return { bundle_dir: 'Untitled.mono', project_json: '{}', manifest_revision: 'a'.repeat(64) };
          case 'workspace_record_created_project':
            activations.push([args.bundleDir, state().currentBundleDir]);
            return;
          case 'show_project_import_message': messages.push(args.message); return;
          case 'save_project_bundle':
            saves.push(JSON.parse(args.projectJson).directories.audio);
            return { project_file: args.bundleDir, manifest_revision: 'b'.repeat(64) };
          case 'import_local_audio': {
            const path = args.sourcePath;
            calls.push(path);
            if (path === blocked) await hold;
            if (path.endsWith('broken.wav')) throw new Error('Unreadable sample');
            if (path === 'empty.wav') return { ...file(path), duration_seconds: 0 };
            return file(path);
          }
        }
      },
    } },
  });
  useDawStore.setState({
    ...useDawStore.getInitialState(), workspace, currentBundleDir: 'Old.mono',
    tracks: createInitialTracks(), regions: [], bpm: 120,
  }, true);
  t.after(async () => {
    finish(); await tick(); state().stop(); state().clearToast(); Reflect.deleteProperty(globalThis, 'window');
  });
  return { finish, messages, calls, scratch, saves, activations };
}

test('an unreadable middle stem does not strand an untracked partial import', async t => {
  const { calls, messages } = desktop(t);
  const before = state().tracks;
  const regions: string[][] = [];
  const unsub = useDawStore.subscribe((s, prev) => {
    if (s.tracks !== prev.tracks || s.regions !== prev.regions) regions.push(s.regions.map(r => r.name));
  });
  await state().importLocalAudioToTrack('trk_vox', 4, ['Lead.wav', 'C:\\Mix\\broken.wav', 'Harmony.wav']);
  unsub();
  assert.deepEqual(calls, ['Lead.wav', 'C:\\Mix\\broken.wav', 'Harmony.wav']);
  assert.deepEqual(regions, [['Lead.wav', 'Harmony.wav']]);
  assert.equal(state().regions[0].trackId, 'trk_vox');
  assert.equal(state().undoLabel, 'Import 2 Audio Stems');
  assert.match(messages.join(' '), /broken\.wav.*Unreadable sample/);
  assert.match(state().toastMessage ?? '', /2.*1/);
  state().undo();
  assert.deepEqual(state().regions, []);
  assert.deepEqual(state().tracks, before);
  state().redo();
  assert.deepEqual(state().regions.map(r => r.name), ['Lead.wav', 'Harmony.wav']);
});

test('the first usable stem keeps the requested lane, and each failed item is reported', async t => {
  const { messages } = desktop(t);
  await state().importLocalAudioToTrack('trk_vox', 0, ['broken.wav', 'Lead.wav', 'empty.wav']);
  assert.deepEqual(state().regions.map(r => [r.name, r.trackId]), [['Lead.wav', 'trk_vox']]);
  assert.match(messages.join(' '), /broken\.wav/);
  assert.match(messages.join(' '), /empty\.wav/);
});

test('a failed batch has no undo entry and does not create empty timeline tracks', async t => {
  const { messages } = desktop(t);
  const before = state().tracks;
  await state().importLocalAudioToTrack('trk_vox', 0, ['empty.wav', 'broken.wav']);
  assert.deepEqual(state().regions, []);
  assert.equal(state().tracks, before);
  assert.equal(state().canUndo, false);
  assert.match(messages.join(' '), /empty\.wav/);
  assert.match(messages.join(' '), /broken\.wav/);
});

test('sibling stems follow the first lane if an existing vocal occupies the drop point', async t => {
  desktop(t);
  await state().importLocalAudioToTrack('trk_vox', 0, ['Prior.wav']);
  await state().importLocalAudioToTrack('trk_vox', 0, ['Lead.wav', 'Harmony.wav', 'Double.wav']);
  assert.deepEqual(state().regions.map(r => r.startBeat), [0, 4, 4, 4]);
  assert.equal(new Set(state().regions.slice(1).map(r => r.trackId)).size, 3);
  assert.equal(state().tracks.at(-1)?.kind, 'master');
  assert.ok(state().tracks.every((track, index) => track.index === index));
});

test('slow decoding cannot roll back a lyric or split stems across different tempos', async t => {
  const { finish } = desktop(t, 'Double.wav');
  const imported = state().importLocalAudioToTrack('trk_vox', 4, ['Lead.wav', 'Double.wav']);
  await tick();
  const pending = state().regions.length;
  state().setLyrics('keep this idea');
  state().setBpm(90);
  finish();
  await imported;
  assert.equal(pending, 0);
  assert.deepEqual(state().regions.map(r => r.durationBeats), [3, 3]);
  state().undo();
  assert.deepEqual(state().regions, []);
  assert.equal(state().bpm, 90);
  assert.equal(state().notebook.lyrics, 'keep this idea');
});

test('a finishing import gets its own undo even during a mixer drag', async t => {
  const { finish } = desktop(t, 'Harmony.wav');
  const imported = state().importLocalAudioToTrack('trk_vox', 0, ['Harmony.wav']);
  await tick();
  state().beginHistoryTransaction('Fader drag');
  state().updateTrack('trk_vox', { faderDb: -9 });
  finish();
  await tick();
  state().commitHistoryTransaction();
  await imported;
  assert.match(state().undoLabel ?? '', /^Import Audio/);
  state().undo();
  assert.equal(state().tracks.find(x => x.id === 'trk_vox')?.faderDb, -9);
  assert.deepEqual(state().regions, []);
  assert.equal(state().undoLabel, 'Fader drag');
});

for (const stage of ['dialog_pick_audio_files', 'workspace_create_project', 'Lead.wav', 'same folder reload']) {
  test('opening a different session rejects a late completion during ' + stage, async t => {
    const { calls, finish, scratch, activations } = desktop(t, stage === 'same folder reload' ? 'Lead.wav' : stage);
    if (stage === 'workspace_create_project') useDawStore.setState({ currentBundleDir: null });
    const paths = stage === 'dialog_pick_audio_files' ? undefined : ['Lead.wav', 'Harmony.wav'];
    const imported = state().importLocalAudioToTrack('trk_vox', 4, paths);
    await tick();
    const destination = stage === 'same folder reload' ? 'Old.mono' : 'New.mono';
    assert.ok(state().importMonoBundleJson(state().exportMonoBundleJson('New project')).ok);
    useDawStore.setState({ currentBundleDir: destination, hasUnsavedChanges: false });
    state().showToast('Opened new project');
    finish();
    await imported;
    assert.equal(state().currentBundleDir, destination);
    assert.deepEqual(state().regions, []);
    assert.equal(state().hasUnsavedChanges, false);
    assert.equal(state().canUndo, false);
    assert.equal(state().toastMessage, 'Opened new project');
    if (stage === 'workspace_create_project') {
      assert.deepEqual(scratch, ['deferred']);
      assert.deepEqual(activations, []);
    }
    assert.deepEqual(calls, ['Lead.wav', 'same folder reload'].includes(stage) ? ['Lead.wav'] : []);
  });
}

test('simultaneous drops share one scratch project and retain separate undo steps', async t => {
  const { finish, scratch, activations } = desktop(t, 'workspace_create_project');
  useDawStore.setState({ currentBundleDir: null });
  const lead = state().importLocalAudioToTrack('trk_vox', 0, ['Lead.wav']);
  const harmony = state().importLocalAudioToTrack('trk_vox', 0, ['Harmony.wav']);
  finish();
  await Promise.all([lead, harmony]);
  assert.deepEqual(scratch, ['deferred']);
  assert.deepEqual(activations, [['Untitled.mono', 'Untitled.mono']]);
  assert.equal(state().regions.length, 2);
  assert.equal(new Set(state().regions.map(r => r.id)).size, 2);
  assert.deepEqual(state().regions.map(r => r.startBeat), [0, 4]);
  state().undo();
  assert.equal(state().regions.length, 1);
  state().undo();
  assert.equal(state().regions.length, 0);
});

test('a deleted target does not redirect in-flight audio to a different track', async t => {
  const { finish } = desktop(t, 'Lead.wav');
  const imported = state().importLocalAudioToTrack('trk_vox', 0, ['Lead.wav']);
  await tick();
  state().deleteTrack('trk_vox');
  finish();
  await imported;
  assert.deepEqual(state().regions, []);
  assert.match(state().toastMessage ?? '', /track was removed/i);
  assert.match(state().undoLabel ?? '', /Delete Track/);
});

test('a prior recording ending between grid divisions does not overlap the imported group', async t => {
  desktop(t);
  await state().importLocalAudioToTrack('trk_vox', 0, ['Prior.wav']);
  const [prior] = state().regions;
  useDawStore.setState({ regions: [{ ...prior, durationBeats: 4.0037 }] });
  await state().importLocalAudioToTrack('trk_vox', 0, ['Lead.wav', 'Harmony.wav']);
  assert.deepEqual(state().regions.map(r => r.startBeat), [0, 4.0037, 4.0037]);
});

test('a save during a slow import waits for all files and repeated shortcuts create one complete save', async t => {
  const { finish, saves } = desktop(t, 'Double.wav');
  useDawStore.setState({ projectNamedByUser: true });
  const imported = state().importLocalAudioToTrack(undefined, 0, ['Lead.wav', 'Double.wav']);
  await tick();
  const save1 = state().requestSaveProject();
  const save2 = state().requestSaveProject();
  await tick();
  const early = saves.length;
  const queued = state().stemSaveQueued;
  finish();
  await imported;
  assert.deepEqual(await Promise.all([save1, save2]), [true, true]);
  assert.equal(early, 0);
  assert.equal(queued, true);
  assert.equal(state().stemSaveQueued, false);
  assert.deepEqual(saves, [['audio/Lead.wav', 'audio/Double.wav']]);
  assert.equal(state().hasUnsavedChanges, false);
});

test('finishing early keeps completed files and does not start another decoder', async t => {
  const { finish, calls } = desktop(t, 'Double.wav');
  const imported = state().importLocalAudioToTrack(undefined, 0, ['Lead.wav', 'Double.wav', 'Extra.wav']);
  await tick();
  const [job] = state().stemImports;
  assert.deepEqual([job.filename, job.done, job.total], ['Double.wav', 1, 3]);
  state().finishStemBatch(job.id);
  assert.equal(state().stemImports[0].finishing, true);
  finish();
  await imported;
  assert.deepEqual(calls, ['Lead.wav', 'Double.wav']);
  assert.deepEqual(state().regions.map(r => r.name), calls);
  assert.equal(state().stemImports.length, 0);
  assert.match(state().toastMessage ?? '', /2 of 3/);
  state().undo();
  assert.deepEqual(state().regions, []);
});

test('manual save waits for parallel batches and a project switch never saves into the next song', async t => {
  const { finish, saves } = desktop(t, 'Lead.wav');
  useDawStore.setState({ projectNamedByUser: true });
  const a = state().importLocalAudioToTrack(undefined, 0, ['Lead.wav']);
  const b = state().importLocalAudioToTrack(undefined, 0, ['Lead.wav', 'Extra.wav']);
  await tick();
  assert.equal(state().stemImports.length, 2);
  const save = state().requestSaveProject();
  assert.ok(state().importMonoBundleJson(state().exportMonoBundleJson('New session')).ok);
  assert.equal(state().stemImports.length, 0);
  finish();
  await Promise.all([a, b]);
  assert.equal(await save, false);
  assert.deepEqual(saves, []);
  assert.equal(state().saveModalOpen, false);
  assert.equal(state().stemSaveQueued, false);
  assert.deepEqual(state().regions, []);
});

test('file operations and updates cannot move or replace a scratch bundle during a native write', async t => {
  const { finish } = desktop(t, 'Lead.wav');
  const imported = state().importLocalAudioToTrack(undefined, 0, ['Lead.wav']);
  await tick();
  state().openSaveModal('save-as');
  assert.equal(state().saveModalOpen, false);
  state().setWorkspaceModalOpen(true, 'hub');
  assert.equal(state().workspaceModalOpen, false);
  assert.equal(await state().saveCurrentProject(true), false);
  await assert.rejects(state().moveWorkspaceBundle('Old.mono'), /audio import/i);
  await assert.rejects(state().createProjectFromTemplate(null, 'Other'), /audio import/i);
  await assert.rejects(state().openProjectBundle('Other.mono'), /audio import/i);
  useDawStore.setState({ updateInfo: {
    ...useDawStore.getInitialState().updateInfo!, update_available: true, installer_url: 'https://example.invalid/setup.exe',
  } });
  await state().installAvailableUpdate();
  assert.match(state().updateError ?? '', /audio import/i);
  assert.equal(state().currentBundleDir, 'Old.mono');
  finish();
  await imported;
  assert.equal(state().stemImports.length, 0);
  state().openSaveModal('save-as');
  assert.equal(state().saveModalOpen, true);
});

test('an accepted scratch does not fail its first import when the catalogue is temporarily offline', async t => {
  const { activations } = desktop(t);
  useDawStore.setState({
    currentBundleDir: null,
    refreshWorkspaceStatus: async () => { throw new Error('Index offline'); },
  });
  await state().importLocalAudioToTrack('trk_vox', 0, ['Lead.wav']);
  assert.deepEqual(activations, [['Untitled.mono', 'Untitled.mono']]);
  assert.equal(state().regions[0]?.wavPath, 'audio/Lead.wav');
  assert.equal(state().projectNamedByUser, false);
  assert.equal(state().scratchBundleDir, 'Untitled.mono');
  assert.equal(state().currentDocumentRevision, 'a'.repeat(64));
});

test('a different destination chosen during scratch creation retains Resume project', async t => {
  const { finish, scratch, activations } = desktop(t, 'workspace_create_project');
  useDawStore.setState({ currentBundleDir: null });
  const pending = state().ensureWorkingBundleDir();
  await tick();
  useDawStore.setState({ currentBundleDir: 'Named.mono', projectNamedByUser: true });
  finish();
  assert.equal(await pending, 'Named.mono');
  assert.deepEqual(scratch, ['deferred']);
  assert.deepEqual(activations, []);
});
