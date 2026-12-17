import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import type { DiscoveredExternalPlugin, LogicInsertSource } from '../types/daw';
import { autoLogicTarget, linkMissingImports, mapLogicInsert, replaceLogicAssignments } from './logicMapping';
import { engineBridge } from './tauriBridge';

const state = useDawStore.getState;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const source: LogicInsertSource = {
  Name: 'CLA-76', WavesName: 'CLA-76', Manufacturer: 'ksWV', Slot: 1, Setting: 'Verse', Subtype: '76CM', Raw: 'QQ==',
};
const mono: DiscoveredExternalPlugin = {
  id: 'mono', uid: 'mono', path: 'Shell.vst3', name: 'CLA-76 Mono', vendor: 'Waves', category: 'Dynamics',
  format: 'VST3', sandboxed: true, hasNativeGui: true, version: '1',
};
const stereo = { ...mono, id: 'stereo', uid: 'stereo', name: 'CLA-76 Stereo' };
const library = [mono, stereo];

function studio(t: test.TestContext) {
  const tracks = createInitialTracks();
  const first = { ...mapLogicInsert(source, mono.id, library), id: 'a', sidechainSourceId: tracks[2].id,
    params: { mixPct: 42, outputDb: -6 }, stateChunkB64: 'b2xk' };
  const second = { ...mapLogicInsert({ ...source, Setting: 'Chorus', Raw: 'Qg==' }, mono.id, library),
    id: 'b', params: { mixPct: 88, outputDb: 1 }, bypass: true, stateChunkB64: 'Qg==', externalParams: { 7: 0.125 } };
  const skipped = mapLogicInsert({ ...source, Name: 'Other', WavesName: 'Other' }, 'skip', library);
  const assigned = mapLogicInsert(source, stereo.id, library);
  tracks[0].inserts = [first, skipped, assigned];
  tracks[1].inserts = [second];
  const control = { hold: false, fail: false, missing: false };
  const captures: string[] = [];
  const writes: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  engineBridge.beginPluginSession();
  useDawStore.setState({
    ...useDawStore.getInitialState(), tracks, currentBundleDir: 'Live.mono', projectNamedByUser: true,
  }, true);
  engineBridge.bindStateProvider(() => ({ ...state(), bundleDir: state().currentBundleDir, playheadBeats: 0 }));
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: {
    async invoke(cmd: string, args: { slotId: string; spec: object }) {
      if (cmd === 'capture_logic_plugin') {
        const id = args.slotId.split(':').at(-1)!;
        captures.push(id);
        if (control.hold) await gate;
        if (control.fail && id === 'b') throw new Error('Worker disconnected');
        if (control.missing && id === 'b') return null;
        return { ...args.spec, state_chunk_b64: id === 'a' ? 'Qw==' : 'RA==',
          param_overrides: { 7: id === 'a' ? 0.25 : 0.625 } };
      }
      if (cmd.includes('save')) writes.push(cmd);
    },
  } } });
  t.after(async () => {
    release();
    await tick();
    state().clearToast();
    engineBridge.beginPluginSession();
    Reflect.deleteProperty(globalThis, 'window');
    assert.deepEqual(writes, []);
  });
  const apply = (choice: string, signal?: AbortSignal) =>
    state().applyImportedPluginAssignments(tracks, replaceLogicAssignments(tracks, source, choice, library), signal);
  return { tracks, control, captures, release, apply, skipped, assigned };
}

test('bulk Stereo reassignment preserves matching slots and restores independent original presets in one Undo', async t => {
  const f = studio(t);
  const choice = autoLogicTarget(source, library);
  assert.equal(choice, 'stereo');
  await f.apply(choice);
  assert.deepEqual(f.captures, ['a', 'b']);
  assert.equal(state().commandHistory.past.length, 1);
  assert.equal(state().tracks[2], f.tracks[2]);
  assert.equal(state().tracks[0].inserts[1], f.skipped);
  assert.equal(state().tracks[0].inserts[2], f.assigned);
  const next = state().tracks.slice(0, 2).map(track => track.inserts[0]);
  assert.deepEqual(next.map(p => p.externalUid), ['stereo', 'stereo']);
  assert.deepEqual(next.map(p => p.params.mixPct), [42, 88]);
  assert.deepEqual(next.map(p => p.stateChunkB64), [undefined, undefined]);
  assert.equal(next[0].sidechainSourceId, f.tracks[2].id);
  assert.equal(next[1].bypass, true);
  await state().undo();
  const original = state().tracks.slice(0, 2).map(track => track.inserts[0]);
  assert.deepEqual(original.map(p => p.externalUid), ['mono', 'mono']);
  assert.deepEqual(original.map(p => p.logicSource?.Setting), ['Verse', 'Chorus']);
  assert.deepEqual(original.map(p => p.stateChunkB64), ['Qw==', 'RA==']);
  assert.deepEqual(original.map(p => p.externalParams?.[7]), [0.25, 0.625]);
  assert.equal(f.tracks[0].inserts[0].stateChunkB64, 'b2xk');
});

test('Skip refuses a partial group capture and preserves missing inserts through Apply, Undo and Redo', async t => {
  const f = studio(t);
  f.control.fail = true;
  const before = state();
  await assert.rejects(f.apply('skip'), /Assignments kept.*Worker disconnected/);
  assert.equal(state().tracks, before.tracks);
  assert.equal(state().commandHistory, before.commandHistory);
  f.control.fail = false;
  f.control.missing = true;
  await f.apply('skip');
  assert.ok(linkMissingImports(state().tracks, library).slice(0, 2).every(t => t.inserts[0].logicRecall === 'skipped'));
  await state().undo();
  assert.deepEqual(state().tracks[1].inserts[0], f.tracks[1].inserts[0]);
  await state().redo();
  assert.equal(state().tracks[0].inserts[0].logicRecall, 'skipped');
  assert.equal(state().tracks[1].inserts[0].logicRecall, 'skipped');
});

test('canceled review stops before the next slot and can retry', async t => {
  const f = studio(t);
  f.control.hold = true;
  const request = new AbortController();
  const pending = f.apply(stereo.id, request.signal);
  await tick();
  request.abort();
  f.release();
  await assert.rejects(pending, /canceled/);
  assert.deepEqual(f.captures, ['a']);
  assert.equal(state().tracks, f.tracks);
  assert.equal(state().commandHistory.past.length, 0);
  await f.apply(stereo.id);
  assert.equal(state().commandHistory.past.length, 1);
});

test('a late assignment cannot overwrite another edit or accept a replaced source slot', async t => {
  const f = studio(t);
  f.control.hold = true;
  const pending = f.apply(stereo.id);
  await tick();
  useDawStore.setState({ notebook: { ...state().notebook, lyrics: 'Keep my new verse' } });
  f.release();
  await assert.rejects(pending, /session changed/i);
  assert.equal(state().tracks, f.tracks);
  assert.equal(state().notebook.lyrics, 'Keep my new verse');
  useDawStore.setState({ tracks: f.tracks.map((track, i) => i === 1 ? { ...track, inserts: [] } : track) });
  const count = f.captures.length;
  await assert.rejects(f.apply('skip'), /changed during review/);
  assert.equal(f.captures.length, count);
  assert.equal(state().tracks[1].inserts.length, 0);
});

test('switching sessions cannot attach captured presets to another project with colliding slot IDs', async t => {
  const f = studio(t);
  const doc = state().exportMonoBundleJson('Another song');
  f.control.hold = true;
  const pending = f.apply(stereo.id);
  await tick();
  assert.ok(state().importMonoBundleJson(doc).ok);
  const replacement = state();
  f.release();
  await assert.rejects(pending, /session changed/i);
  assert.equal(state().projectTitle, 'Another song');
  assert.equal(state().tracks, replacement.tracks);
  assert.equal(state().commandHistory, replacement.commandHistory);
});
