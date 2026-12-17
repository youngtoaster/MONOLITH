import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { useDawStore } from '../store/useDawStore';
import { engineBridge } from './tauriBridge';

const state = useDawStore.getState;

function setup(t: TestContext) {
  const prev = state();
  t.after(() => useDawStore.setState(prev, true));
  useDawStore.setState({
    updateInfo: {
      current_version: '1.0.0', latest_version: '1.0.1', update_available: true,
      release_name: 'MONOLITH', release_notes: '', release_url: '', published_at: '',
      installer_url: 'https://example.invalid/update', installer_name: 'setup.exe', installer_size_bytes: 123,
    },
    showToast: () => {},
  });
  const install = t.mock.method(engineBridge, 'downloadAndInstallUpdate', async () => {});
  const recovery = t.mock.method(engineBridge, 'saveRecoverySession', async () => {});
  return { install, recovery };
}

test('updating from the clean project hub preserves previous recovery and ignores duplicate clicks', async t => {
  const { install, recovery } = setup(t);
  await Promise.all([state().installAvailableUpdate(), state().installAvailableUpdate()]);
  assert.equal(install.mock.callCount(), 1);
  assert.equal(recovery.mock.callCount(), 0);
  useDawStore.setState({ tracks: state().tracks.map(track => ({ ...track, recordArm: track.kind === 'midi' })) });
  state().toggleRecord();
  assert.equal(state().isRecording, false);
});

test('a recording blocks restart and stays active', async t => {
  const { install, recovery } = setup(t);
  useDawStore.setState({ isRecording: true, hasUnsavedChanges: true });
  await state().installAvailableUpdate();
  assert.equal(install.mock.callCount(), 0);
  assert.equal(recovery.mock.callCount(), 0);
  assert.equal(state().isRecording, true);
  assert.equal(state().updatingNow, false);
  assert.match(state().updateError ?? '', /recording/);
});

test('an unresolved take blocks an update even when recording has stopped', async t => {
  const { install } = setup(t);
  const interrupted = {
    isRecording: false,
    recordingFailure: { message: 'Disk full', bundleDir: 'Song', wavRel: 'audio/take.wav' },
  };
  useDawStore.setState(interrupted);
  await state().installAvailableUpdate();
  assert.equal(install.mock.callCount(), 0);
  assert.match(state().updateError ?? '', /unfinished recording/);
});

test('restart requires a successful save of the same session with no newer edits', async t => {
  const { install } = setup(t);
  useDawStore.setState({ currentBundleDir: 'Song', hasUnsavedChanges: true });
  for (const saved of [false, true]) {
    useDawStore.setState({ saveCurrentProject: async () => saved });
    await state().installAvailableUpdate();
    assert.equal(install.mock.callCount(), 0);
    assert.equal(state().updatingNow, false);
    assert.match(state().updateError ?? '', /Save/);
  }
  useDawStore.setState({ saveCurrentProject: async () => {
    useDawStore.setState({ currentBundleDir: 'Different song', hasUnsavedChanges: false });
    return true;
  } });
  await state().installAvailableUpdate();
  assert.equal(install.mock.callCount(), 0);
  assert.match(state().updateError ?? '', /session changed/);
  useDawStore.setState({ hasUnsavedChanges: true, saveCurrentProject: async () => {
    useDawStore.setState({ hasUnsavedChanges: false });
    return true;
  } });
  await state().installAvailableUpdate();
  assert.equal(install.mock.callCount(), 1);
});

test('scratch updates snapshot plug-ins and wait for recovery to succeed', async t => {
  const { install, recovery } = setup(t);
  useDawStore.setState({ hasUnsavedChanges: true });
  const snapshot = t.mock.method(engineBridge, 'snapshotProjectPlugins', async () =>
    state().exportMonoBundleJson('Recovered scratch'));
  recovery.mock.mockImplementationOnce(async () => { throw new Error('Disk full'); });
  await state().installAvailableUpdate();
  assert.equal(install.mock.callCount(), 0);
  assert.equal(state().updateError, 'Disk full');
  await state().installAvailableUpdate();
  assert.equal(snapshot.mock.callCount(), 2);
  assert.equal(recovery.mock.callCount(), 2);
  assert.equal(install.mock.callCount(), 1);
  const recovered = recovery.mock.calls[1].arguments[0];
  assert.ok(recovered);
  assert.equal(JSON.parse(recovered).session.title, 'Recovered scratch');
});
