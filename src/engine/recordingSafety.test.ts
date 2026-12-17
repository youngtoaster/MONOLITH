import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialTracks } from '../data/defaultSession';
import { recordingBusy, useDawStore } from '../store/useDawStore';
import type { RecordedTakeResult, WorkspaceStatus } from '../types/daw';
import { engineBridge } from './tauriBridge';

const state = useDawStore.getState;
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
const take: RecordedTakeResult = {
  wav_relative_path: 'audio/rec01.wav', peak_relative_path: 'peaks/rec01.peak',
  duration_seconds: 4, peaks: [0.1, 0.2], transients: [0.5],
};
const source = 'Studio/Projects/Untitled Session.mono';
const target = 'Studio/Projects/Chorus.mono';
const workspace: WorkspaceStatus = {
  needs_setup: false, projects_root: 'Studio', suggested_default: 'Studio',
  last_opened_bundle: null, bounces_dir: null, library_dir: null,
  projects: [], templates: [], custom_plugin_paths: [],
};
const rename = { mode: 'first-save' as const, projectName: 'Chorus', targetParentDir: 'Studio/Projects' };

engineBridge.bindStateProvider(() => ({
  ...state(), bundleDir: state().currentBundleDir, playheadBeats: 0,
}));

// Simulate the native recorder writing and decoding a WAV much more slowly
// than the user can press Space, Save, Open, or the window's close button.
async function record(t: test.TestContext, scratch = false, prepareVocal = false) {
  const tracks = createInitialTracks();
  const track = tracks.find(t => t.kind === 'audio')!;
  for (const t of tracks) t.recordArm = t === track;
  let finish!: (result: RecordedTakeResult | null) => void;
  let fail!: (error: Error) => void;
  const writing = new Promise<RecordedTakeResult | null>((ok, err) => { finish = ok; fail = err; });
  const commands: string[] = [];
  const saves: Array<{ projectJson: string; consumeScratch?: boolean }> = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { __TAURI_INTERNALS__: { invoke: async (cmd: string, args: typeof saves[number]) => {
      commands.push(cmd);
      switch (cmd) {
        case 'workspace_status': return workspace;
        case 'start_recording_take': return take.wav_relative_path;
        case 'stop_recording_take': return writing;
        case 'save_project_bundle': saves.push(args); return source;
        case 'workspace_save_project_as':
          saves.push(args); return { bundle_dir: target, project_json: args.projectJson };
        case 'confirm_project_action': return false;
        case 'load_project_bundle': return JSON.stringify(state().exportMonoBundleJson('Other song'));
      }
    } } },
  });
  t.after(async () => {
    if (state().isRecording) state().stop();
    finish(take);
    await turn();
    state().clearToast();
    Reflect.deleteProperty(globalThis, 'window');
  });
  useDawStore.setState({
    ...useDawStore.getInitialState(), tracks, selectedTrackId: track.id, regions: [],
    currentBundleDir: source, workspace, projectNamedByUser: !scratch, scratchBundleDir: scratch ? source : null,
  }, true);
  if (prepareVocal) state().prepareRecordingTrack();
  engineBridge.setPlayheadBeats(6);
  state().toggleRecord();
  await turn();
  assert.equal(state().isRecording, true);
  return { commands, saves, finish, fail, track };
}

for (const silent of [false, true]) {
  test(`Space then ${silent ? 'silent save' : 'Save'} includes the finalized WAV at the recorded beat`, async t => {
    const { finish, saves, commands, track } = await record(t);
    state().togglePlay();
    const saved = silent ? state().saveCurrentProject(true) : state().requestSaveProject();
    await turn();
    assert.equal(recordingBusy(), true);
    assert.equal(saves.length, 0);
    finish(take);
    assert.equal(await saved, true);
    assert.equal(recordingBusy(), false);
    assert.equal(commands.filter(c => c === 'stop_recording_take').length, 1);
    assert.equal(saves.length, 1);
    const [clip] = JSON.parse(saves[0].projectJson).regions;
    assert.equal(clip.wavPath, take.wav_relative_path);
    assert.equal(clip.startBeat, 6);
    assert.equal(clip.trackId, track.id);
    assert.equal(state().hasUnsavedChanges, false);
  });
}

test('first Save waits before prompting for a name or consuming a scratch folder', async t => {
  const { finish, saves } = await record(t, true);
  assert.equal(await state().requestSaveProject(), false);
  assert.equal(state().saveModalOpen, false);
  await assert.rejects(state().confirmSaveProject(rename), /recording/i);
  state().togglePlay();
  const waiting = state().requestSaveProject();
  await turn();
  assert.equal(state().saveModalOpen, false);
  assert.equal(saves.length, 0);
  finish(take);
  assert.equal(await waiting, false);
  assert.equal(state().saveModalOpen, true);
  await state().confirmSaveProject(rename);
  assert.equal(state().currentBundleDir, target);
  assert.equal(saves[0].consumeScratch, true);
  assert.equal(JSON.parse(saves[0].projectJson).regions[0].wavPath, take.wav_relative_path);
});

test('Save As and history wait for a vocal take to have a destination', async t => {
  const { finish, saves } = await record(t, false, true);
  const trackId = state().activeRecordTrackId;
  const history = state().commandHistory;
  state().undo();
  assert.equal(state().commandHistory, history);
  assert.equal(await state().saveCurrentProject(true), false);
  state().stop();
  state().jumpHistoryTo(0);
  assert.equal(state().commandHistory, history);
  state().openSaveModal('save-as');
  assert.equal(state().saveModalOpen, false);
  finish(take);
  await turn();
  assert.equal(state().saveModalOpen, true);
  assert.equal(state().saveModalMode, 'save-as');
  await state().confirmSaveProject({ ...rename, mode: 'save-as' });
  assert.equal(JSON.parse(saves[0].projectJson).regions[0].trackId, trackId);
  state().undo();
  assert.equal(state().regions.length, 0);
});

test('project switches and target removal cannot orphan an in-flight take', async t => {
  const { finish, commands, track } = await record(t);
  state().togglePlay();
  const current = state().exportMonoBundleJson();
  await assert.rejects(state().openProjectPath(target), /recording/i);
  await assert.rejects(state().openProjectBundle(target, current), /recording/i);
  await assert.rejects(state().createProjectFromTemplate(null, 'Other'), /recording/i);
  await assert.rejects(state().deleteWorkspaceBundle(source), /recording/i);
  assert.equal(state().importMonoBundleJson(current).ok, false);
  state().deleteTrack(track.id);
  state().deleteSelectedTracks([track.id]);
  assert.ok(state().tracks.includes(track));
  assert.equal(commands.includes('load_project_bundle'), false);
  finish(take);
  await turn();
  await state().openProjectPath(target);
  assert.ok(commands.includes('confirm_project_action'));
  assert.equal(state().currentBundleDir, source);
  assert.equal(state().regions[0].wavPath, take.wav_relative_path);
  assert.equal(state().hasUnsavedChanges, true);
});

test('disk errors cancel queued saves, persist beyond the toast and protect the original scratch folder', async t => {
  const { fail, saves } = await record(t, true);
  state().togglePlay();
  const manual = state().requestSaveProject();
  const silent = state().saveCurrentProject(true);
  fail(new Error('Disk full'));
  assert.deepEqual(await Promise.all([manual, silent]), [false, false]);
  assert.equal(recordingBusy(), false);
  state().clearToast();
  assert.deepEqual(state().recordingFailure, { message: 'Disk full', bundleDir: source, wavRel: take.wav_relative_path });
  assert.equal(state().saveModalOpen, false);
  assert.equal(state().hasUnsavedChanges, true);
  await assert.rejects(state().openProjectPath(target), /recording/i);
  await assert.rejects(state().confirmSaveProject(rename), /recording/i);
  assert.equal(saves.length, 0);
  state().dismissRecordingFailure();
  await state().confirmSaveProject(rename);
  assert.equal(saves[0].consumeScratch, false);
});

for (const [reason, result] of [
  ['missing', null],
  ['zero-length', { ...take, duration_seconds: 0 }],
  ['mismatched', { ...take, wav_relative_path: 'audio/other.wav' }],
] as const) {
  test(`a ${reason} take cannot be reported as successfully saved`, async t => {
    const { finish, saves } = await record(t);
    state().togglePlay();
    const saving = state().requestSaveProject();
    finish(result);
    assert.equal(await saving, false);
    assert.equal(saves.length, 0);
    assert.ok(state().recordingFailure?.message);
  });
}
