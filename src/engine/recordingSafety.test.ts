import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialTracks } from '../data/defaultSession';
import { recordingBusy, useDawStore } from '../store/useDawStore';
import type { RecordedTakeResult, WorkspaceStatus } from '../types/daw';
import { buildSyncPayload, engineBridge } from './tauriBridge';

const state = useDawStore.getState;
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
const take: RecordedTakeResult = {
  wav_relative_path: 'audio/rec01.wav', peak_relative_path: 'peaks/rec01.peak',
  duration_seconds: 4, capture_start_beat: 6, peaks: [0.1, 0.2], transients: [0.5],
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
async function record(t: test.TestContext, scratch = false, prepareVocal = false, requestBeat = 6) {
  const tracks = createInitialTracks();
  const track = tracks.find(t => t.kind === 'audio')!;
  for (const t of tracks) t.recordArm = t === track;
  let finish!: (result: RecordedTakeResult | { cancelled: true } | null) => void;
  let fail!: (error: Error) => void;
  const writing = new Promise<RecordedTakeResult | { cancelled: true } | null>((ok, err) => { finish = ok; fail = err; });
  const commands: string[] = [];
  const saves: Array<{ projectJson: string; namingScratch?: boolean }> = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { __TAURI_INTERNALS__: { invoke: async (cmd: string, args: typeof saves[number]) => {
      commands.push(cmd);
      switch (cmd) {
        case 'workspace_status': return workspace;
        case 'start_recording_take': return take.wav_relative_path;
        case 'stop_recording_take': return writing;
        case 'save_project_bundle':
          saves.push(args); return { project_file: source, manifest_revision: 'b'.repeat(64) };
        case 'workspace_save_project_as':
          saves.push(args); return { bundle_dir: target, project_json: args.projectJson, manifest_revision: 'c'.repeat(64) };
        case 'confirm_project_action': return false;
        case 'load_project_bundle':
          return { bundle_dir: target, project_json: JSON.stringify(state().exportMonoBundleJson('Other song')), manifest_revision: 'a'.repeat(64) };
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
    currentBundleDir: source, currentDocumentRevision: 'a'.repeat(64), workspace,
    projectNamedByUser: !scratch, scratchBundleDir: scratch ? source : null,
  }, true);
  if (prepareVocal) state().prepareRecordingTrack();
  engineBridge.setPlayheadBeats(requestBeat);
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
    assert.equal(state().currentDocumentRevision, 'b'.repeat(64));
    const [clip] = JSON.parse(saves[0].projectJson).regions;
    assert.equal(clip.wavPath, take.wav_relative_path);
    assert.equal(clip.startBeat, 6);
    assert.equal(clip.trackId, track.id);
    assert.equal(state().hasUnsavedChanges, false);
  });
}

test('first Save waits before asking for a name and never requests scratch deletion', async t => {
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
  assert.ok(!('consumeScratch' in saves[0]));
  assert.equal(saves[0].namingScratch, true);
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
  await assert.rejects(state().moveWorkspaceBundle(source), /recording/i);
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
  assert.ok(!('consumeScratch' in saves[0]));
  // A failed take may still be recoverable in the old folder. It no
  // longer qualifies for reusing that destination as a first save.
  assert.equal(saves[0].namingScratch, false);
});

for (const [reason, result] of [
  ['missing', null],
  ['zero-length', { ...take, duration_seconds: 0 }],
  ['missing capture position', { ...take, capture_start_beat: null }],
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

test('record over a split comp without skipping the first bars of the new pass', async t => {
  const { finish, track } = await record(t);
  const durationBeats = take.duration_seconds * state().bpm / 60;
  const prior = {
    id: 'old', name: 'Prior take', color: '#38b2c4', recordedAt: '15:30',
    wavPath: 'audio/old.wav', peakCachePath: 'peaks/old.peak', peaks: [0.1, 0.3],
    transients: [1], sourceLeadBeats: 2.25,
  };
  useDawStore.setState({ regions: [{
    id: 'clip', trackId: track.id, kind: 'audio', name: 'Hook', startBeat: 6, durationBeats, offsetBeats: 3.25,
    clipGainDb: 0, fadeInBeats: 0, fadeOutBeats: 0, fadeInCurve: 0, fadeOutCurve: 0, crossfadeOutBeats: 0,
    color: '#38b2c4', muted: false, wavPath: prior.wavPath, peaks: prior.peaks,
    takeFolder: { expanded: true, activeCompName: 'Comp A', takes: [prior],
      segments: [{ id: 'seg', startBeat: 0, endBeat: durationBeats, takeId: prior.id }] },
  }] });
  state().togglePlay();
  finish(take);
  await turn();
  const sync = () => buildSyncPayload({ ...state(), bundleDir: source, playheadBeats: 6 }).regions[0];
  const clip = state().regions[0];
  assert.equal(state().regions.length, 1);
  assert.equal(clip.takeFolder?.takes.length, 2);
  assert.equal(sync().offset_beats, 0);
  assert.equal(sync().take_segments[0].wav_path, take.wav_relative_path);
  assert.equal(sync().take_segments[0].source_lead_beats ?? 0, 0);
  state().setCompSegmentTake(clip.id, clip.takeFolder!.segments[0].id, prior.id);
  assert.equal(sync().take_segments[0].wav_path, prior.wavPath);
  assert.equal(sync().take_segments[0].source_lead_beats, 5.5);
  const bundle = state().exportMonoBundleJson();
  assert.deepEqual(new Set(bundle.directories.audio), new Set([prior.wavPath, take.wav_relative_path]));
  assert.deepEqual(new Set(bundle.directories.peaks), new Set([prior.peakCachePath, take.peak_relative_path]));
  assert.ok(state().importMonoBundleJson(JSON.stringify(bundle)).ok);
  assert.equal(sync().take_segments[0].source_lead_beats, 5.5);
});

for (const title of ['Untitled Session', 'Empty Studio Session']) {
  test('reopened ' + title + ' saves in place; Save As never requests removal', async t => {
    const { finish, saves } = await record(t);
    state().stop();
    finish(take);
    await turn();
    await state().openProjectBundle(source, state().exportMonoBundleJson(title), 'a'.repeat(64));
    assert.equal(state().projectNamedByUser, true);
    assert.equal(state().scratchBundleDir, null);
    state().setLyrics('new verse');
    assert.equal(await state().requestSaveProject(), true);
    assert.equal(state().saveModalOpen, false);
    assert.equal(state().currentBundleDir, source);
    await state().confirmSaveProject({ ...rename, mode: 'save-as' });
    assert.equal(saves.length, 2);
    assert.ok(!('consumeScratch' in saves[1]));
    assert.equal(saves[1].namingScratch, false);
    assert.equal(JSON.parse(saves[1].projectJson).session.notebook.lyrics, 'new verse');
    assert.equal(state().currentBundleDir, target);
  });
}


test('the finalized audio follows the first captured transport beat, not a stale renderer punch request', async t => {
  const { finish } = await record(t, false, false, 8);
  state().stop();
  const completed = { ...take, capture_start_beat: 9.5 };
  finish(completed);
  await turn();
  const clip = state().regions.find(r => r.wavPath === take.wav_relative_path)!;
  assert.equal(clip.startBeat, 9.5);
  state().undo();
  assert.equal(state().regions.length, 0);
  state().redo();
  assert.equal(state().regions[0].startBeat, 9.5);
});

test('R on a multi-selection arms only that track and holds it through a vocal take', async t => {
  const tracks = createInitialTracks();
  const first = tracks.find(track => track.kind === "audio")!;
  const vocal = { ...first, id: "second-vocal", index: tracks.length, name: "Double" };
  tracks.push(vocal);
  const calls: Record<string, unknown>[] = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { __TAURI_INTERNALS__: { invoke: async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'start_recording_take') { calls.push(args); return take.wav_relative_path; }
      if (cmd === 'stop_recording_take') return take;
    } } },
  });
  t.after(async () => {
    if (state().isRecording) state().stop();
    await turn();
    state().clearToast();
    Reflect.deleteProperty(globalThis, 'window');
  });
  useDawStore.setState({
    ...useDawStore.getInitialState(), tracks, selectedTrackId: first.id, regions: [],
    selectedTrackIds: [first.id, vocal.id], currentBundleDir: source, workspace,
    countInEnabled: true, countInBars: 2, timeSigNum: 3,
  }, true);
  state().updateTrack(vocal.id, { recordArm: true });
  const armed = () => state().tracks.filter(t => t.recordArm).map(t => t.id);
  assert.deepEqual(armed(), [vocal.id]);
  engineBridge.setPlayheadBeats(6);
  state().toggleRecord();
  state().updateTrack(first.id, { recordArm: true });
  await turn();
  assert.equal(state().activeRecordTrackId, vocal.id);
  assert.deepEqual(calls, [{ bundleDir: source, countIn: true, timeSigNum: 6, punchBeat: 6 }]);
  state().selectTrack(first.id);
  state().updateTrack(first.id, { recordArm: true });
  assert.deepEqual(armed(), [vocal.id]);
  state().stop();
  await turn();
  assert.equal(state().regions[0].trackId, vocal.id);
  assert.equal(state().regions[0].startBeat, 6);
});

test('ambiguous legacy arms never fall back to track order or a guessed vocal', () => {
  const tracks = createInitialTracks().map(t => ({ ...t, recordArm: t.kind === 'audio' || t.kind === 'midi' }));
  useDawStore.setState({ ...useDawStore.getInitialState(), tracks, selectedTrackId: 'master' }, true);
  state().toggleRecord();
  assert.equal(state().isRecording, false);
  assert.match(state().toastMessage!, /Choose one/);
  state().clearToast();
});

test('stopping during pre-roll leaves no clip, retry alert or failed take', async t => {
  const { finish } = await record(t);
  state().stop();
  finish({ cancelled: true });
  await turn();
  assert.equal(state().regions.length, 0);
  assert.equal(state().recordingStopAwaitingRetry, false);
  assert.equal(recordingBusy(), false);
  assert.match(state().toastMessage!, /Count-in cancelled/);
});

test('setCountInBars accepts 1 through 4 pre-roll bars and toggles off at 0', () => {
  useDawStore.setState({ ...useDawStore.getInitialState() }, true);
  state().setCountInBars(3);
  assert.equal(state().countInEnabled, true);
  assert.equal(state().countInBars, 3);
  state().setCountInBars(0);
  assert.equal(state().countInEnabled, false);
  assert.equal(state().countInBars, 3);
});
