import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_REFERENCE_TRACK } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import { engineBridge } from './tauriBridge';

const state = useDawStore.getState;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const reference = {
  ...DEFAULT_REFERENCE_TRACK, loaded: true, name: 'Song.wav', filePath: 'audio/ref.wav',
  integratedLufs: -12, gainOffsetDb: -2, activeB: false, autoLoudnessMatch: true,
};

engineBridge.bindStateProvider(() => ({
  ...state(), bundleDir: state().currentBundleDir, playheadBeats: 0,
}));

function desktop(t: test.TestContext, delay: 'sync_daw_session' | 'set_reference_ab') {
  const commands: string[] = [];
  const result = { b: false, gain: 0 };
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const gate = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  let wait = true;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    __TAURI_INTERNALS__: { async invoke(cmd: string, args: any) {
      if (cmd === delay && wait) {
        wait = false;
        await gate;
      }
      if (cmd === 'sync_daw_session') {
        result.b = args.payload.reference?.active_b ?? false;
        result.gain = args.payload.reference?.gain_offset_db ?? 0;
        commands.push('graph');
      } else if (cmd === 'set_reference_ab') {
        result.b = args.activeB;
        result.gain = args.autoMatch ? args.matchGainDb : 0;
        commands.push(result.b ? 'B' : 'A');
      }
    } },
  } });
  useDawStore.setState({
    ...useDawStore.getInitialState(), currentBundleDir: 'Studio.mono', referenceTrack: reference,
  }, true);
  t.after(async () => {
    resolve(); await tick(); state().clearToast(); Reflect.deleteProperty(globalThis, 'window');
  });
  return { resolve, reject, commands, result };
}

test('toggles during slow media loading settle after the graph, using only the latest choice', async t => {
  const { result, commands, resolve } = desktop(t, 'sync_daw_session');
  const loading = engineBridge.syncSession(true);
  await tick();
  state().toggleReferenceAB();
  state().toggleReferenceAB();
  state().toggleReferenceAB();
  state().toggleReferenceAutoMatch();
  resolve();
  await loading; await tick();
  assert.deepEqual(result, { b: true, gain: 0 });
  assert.deepEqual(commands, ['graph', 'B']);
});

test('a late switch cannot leak to a different project or a same-path replacement', async t => {
  const { commands, resolve } = desktop(t, 'sync_daw_session');
  const loading = engineBridge.syncSession(true);
  await tick();
  state().toggleReferenceAB();
  useDawStore.setState({ referenceTrack: { ...reference } });
  const next = engineBridge.syncSession(true);
  resolve();
  await Promise.all([loading, next]); await tick();
  assert.deepEqual(commands, ['graph', 'graph']);
});

test('a failed graph never enables B on an unrelated previously playing mix', async t => {
  const { commands, reject } = desktop(t, 'sync_daw_session');
  const loading = engineBridge.syncSession(true);
  await tick();
  state().toggleReferenceAB();
  reject(new Error('Missing media'));
  await assert.rejects(loading, /Missing media/);
  await tick();
  assert.deepEqual(commands, []);
});

test('a slow control acknowledgement never reverses the last button press', async t => {
  const { commands, result, resolve } = desktop(t, 'set_reference_ab');
  await engineBridge.syncSession(true);
  commands.length = 0;
  state().toggleReferenceAB();
  await tick();
  state().toggleReferenceAB();
  resolve(); await tick();
  assert.deepEqual(result, { b: false, gain: -2 });
  assert.deepEqual(commands, ['B', 'A']);
});

test('clicking B after a rejected session cannot switch the previously accepted project', async t => {
  const { commands, resolve } = desktop(t, 'set_reference_ab');
  resolve();
  await engineBridge.syncSession(true);
  const failed = desktop(t, 'sync_daw_session');
  useDawStore.setState({
    currentBundleDir: 'Missing.mono', referenceTrack: { ...reference },
  });
  const loading = engineBridge.syncSession(true);
  await tick();
  failed.reject(new Error('Logic audio files unavailable'));
  await assert.rejects(loading, /Logic audio/);
  state().toggleReferenceAB();
  await tick();
  assert.deepEqual(commands, ['graph']);
  assert.deepEqual(failed.commands, []);
  assert.equal(state().referenceTrack.activeB, false);
  assert.match(state().toastMessage ?? '', /not ready/);
});

test('switching a newly selected file before its graph is accepted never auditions the old file', async t => {
  const { commands, resolve } = desktop(t, 'set_reference_ab');
  resolve();
  await engineBridge.syncSession(true);
  useDawStore.setState({ referenceTrack: { ...reference, filePath: 'audio/new.wav' } });
  state().toggleReferenceAB();
  await tick();
  assert.deepEqual(commands, ['graph']);
  await engineBridge.syncSession(true);
  state().toggleReferenceAB();
  await tick();
  assert.deepEqual(commands, ['graph', 'graph', 'B']);
});

test('a rejected B switch restores A and surfaces the error', async t => {
  const { reject, commands } = desktop(t, 'set_reference_ab');
  await engineBridge.syncSession(true);
  state().toggleReferenceAB();
  reject(new Error('Reference unavailable'));
  await tick();
  assert.deepEqual(commands, ['graph']);
  assert.equal(state().referenceTrack.activeB, false);
  assert.match(state().toastMessage ?? '', /switch failed.*unavailable/i);
});

test('an old rejection cannot replace the current reference', async t => {
  const { reject } = desktop(t, 'set_reference_ab');
  await engineBridge.syncSession(true);
  state().toggleReferenceAB();
  const next = { ...reference, name: 'New reference', filePath: 'audio/new.wav' };
  useDawStore.setState({ referenceTrack: next });
  reject(new Error('Previous file failed'));
  await tick();
  assert.equal(state().referenceTrack, next);
  assert.doesNotMatch(state().toastMessage ?? '', /Previous file failed/);
});

test('acknowledged live switches keep Logic resume available without rebuilding plug-ins', async t => {
  const { commands, resolve } = desktop(t, 'set_reference_ab');
  useDawStore.setState({
    tracks: state().tracks.map((track, i) => i ? track : { ...track, logicProjectData: 'original' }),
  });
  await engineBridge.syncSession(true);
  assert.equal(engineBridge.canResumeLogic(), true);
  state().toggleReferenceAB();
  assert.equal(engineBridge.canResumeLogic(), false);
  resolve(); await tick();
  assert.equal(engineBridge.canResumeLogic(), true);
  assert.deepEqual(commands, ['graph', 'B']);
  useDawStore.setState({ referenceTrack: { ...reference, filePath: 'audio/another.wav' } });
  assert.equal(engineBridge.canResumeLogic(), false);
});

test('an active reference retries a full graph only if live Auto LUFS is rejected', async t => {
  const { commands, result, reject } = desktop(t, 'set_reference_ab');
  useDawStore.setState({ referenceTrack: { ...reference, activeB: true } });
  await engineBridge.syncSession(true);
  state().toggleReferenceAutoMatch();
  reject(new Error('Audio queue full'));
  await tick();
  assert.deepEqual(commands, ['graph', 'graph']);
  assert.deepEqual(result, { b: true, gain: 0 });
});
