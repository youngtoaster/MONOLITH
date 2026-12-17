import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialRegions, createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import type { PluginInstance } from '../types/daw';
import { engineBridge } from './tauriBridge';
import { makeTrackPreset } from './trackPresets';

const state = useDawStore.getState;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const gain = (id: string): PluginInstance => ({
  id, kind: 'external', name: id, vendor: 'Gain', externalFormat: 'CLAP',
  externalUid: 'gain', externalPath: 'gain.clap', stateChunkB64: 'b2xk',
  externalParams: { 7: 0.125 }, params: {}, mode: 'Stereo', bypass: false, sidechainSourceId: 'aux_fx',
});

function session(t: test.TestContext) {
  const tracks = createInitialTracks();
  const vocal = tracks.find(track => track.kind === 'audio')!;
  const bus = tracks.find(track => track.kind === 'aux')!;
  const preset = makeTrackPreset('Dry and space', [
    { ...vocal, inserts: [gain('next')], faderDb: -5 }, bus,
  ], tracks);
  tracks[0].inserts.push(gain('neighbor'));
  vocal.groupId = 'A';
  vocal.inserts.unshift(gain('old'), gain('second'));
  const target = () => state().tracks.find(track => track.id === vocal.id)!;
  const captures: string[] = [];
  const writes: string[] = [];
  const control = { hold: false, fail: false, absent: false };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  engineBridge.beginPluginSession();
  useDawStore.setState({
    ...useDawStore.getInitialState(), tracks, regions: createInitialRegions(), sourceBeats: [],
    currentBundleDir: 'Original.mono', projectNamedByUser: true,
  }, true);
  engineBridge.bindStateProvider(() => ({ ...state(), bundleDir: state().currentBundleDir, playheadBeats: 0 }));
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: {
    async invoke(cmd: string, args: { slotId: string; spec: object }) {
      if (cmd === 'capture_logic_plugin') {
        const id = args.slotId.split(':').at(-1)!;
        captures.push(id);
        if (control.hold) await gate;
        if (control.fail && id === 'second') throw new Error('Worker stopped');
        if (control.absent && id === 'second') return null;
        return { ...args.spec, state_chunk_b64: 'bmV3', param_overrides: { 7: id === 'old' ? 0.625 : 0.875 } };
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
  const apply = (signal?: AbortSignal) => state().loadTrackPreset(vocal.id, preset, signal);
  return { vocal, bus, preset, target, captures, control, release, apply };
}

test('preset Apply captures just the outgoing inserts and preserves native settings and routing across Undo / Redo', async t => {
  const { vocal, bus, preset, target, captures, apply } = session(t);
  const original = structuredClone(vocal);
  const regions = state().regions;
  const notes = await apply();
  assert.match(notes.join(' '), /installation/);
  assert.deepEqual(captures, ['old', 'second']);
  const incoming = target().inserts[0];
  assert.notEqual(incoming.id, preset.source.inserts[0].id);
  const newBus = target().sends[0].targetBusId;
  assert.notEqual(newBus, bus.id);
  assert.equal(incoming.sidechainSourceId, newBus);
  assert.equal(target().groupId, 'A');
  assert.equal(target().inputSource, vocal.inputSource);
  assert.equal(state().tracks[0].inserts.at(-1)?.id, 'neighbor');
  assert.equal(state().commandHistory.past.length, 1);
  await state().undo();
  await tick();
  assert.deepEqual(captures, ['old', 'second', incoming.id]);
  assert.equal(state().tracks.some(track => track.id === newBus), false);
  assert.deepEqual(target(), { ...original, inserts: original.inserts.map((p, i) =>
    i > 1 ? p : { ...p, stateChunkB64: 'bmV3', externalParams: { 7: i === 0 ? 0.625 : 0.875 } }) });
  assert.deepEqual(state().regions, regions);
  assert.deepEqual(vocal, original);
  await state().redo();
  await tick();
  assert.equal(target().inserts[0].id, incoming.id);
  assert.equal(target().inserts[0].externalParams?.[7], 0.875);
  assert.equal(target().inserts[0].sidechainSourceId, newBus);
  assert.equal(preset.source.inserts[0].externalParams?.[7], 0.125);
});

test('preset Apply refuses a partial capture, then restores an unavailable preset unchanged on Undo', async t => {
  const f = session(t);
  const before = state();
  f.control.fail = true;
  await assert.rejects(f.apply(), /Track kept.*second.*Worker stopped/);
  assert.equal(state().tracks, before.tracks);
  assert.equal(state().commandHistory, before.commandHistory);
  f.control.fail = false;
  f.control.absent = true;
  await f.apply();
  await state().undo();
  await tick();
  assert.deepEqual(f.target().inserts[1], f.vocal.inserts[1]);
  assert.equal(f.target().inserts[0].externalParams?.[7], 0.625);
});

test('canceling Apply does not check the next editor, remove the chain or add a history entry', async t => {
  const f = session(t);
  const before = state();
  const request = new AbortController();
  f.control.hold = true;
  const pending = f.apply(request.signal);
  await tick();
  await assert.rejects(f.apply(), /Wait for/);
  request.abort();
  f.release();
  await assert.rejects(pending, /canceled/);
  assert.deepEqual(f.captures, ['old']);
  assert.equal(state().tracks, before.tracks);
  assert.equal(state().commandHistory, before.commandHistory);
  await f.apply();
  assert.equal(state().commandHistory.past.length, 1);
});

test('an outdated preset Apply cannot replace later edits or a different session with matching track IDs', async t => {
  const f = session(t);
  const replacement = state().exportMonoBundleJson('Second song');
  f.control.hold = true;
  const pending = f.apply();
  await tick();
  assert.ok(state().importMonoBundleJson(replacement).ok);
  const after = state();
  f.release();
  await assert.rejects(pending, /session changed/i);
  assert.equal(state().tracks, after.tracks);
  assert.equal(state().commandHistory, after.commandHistory);
  assert.equal(state().projectTitle, 'Second song');
});

test('a lyric written during Apply wins and no preset is accepted', async t => {
  const f = session(t);
  f.control.hold = true;
  const pending = f.apply();
  await tick();
  useDawStore.setState({ notebook: { ...state().notebook, lyrics: 'Keep these words' } });
  f.release();
  await assert.rejects(pending, /session changed/i);
  assert.equal(state().notebook.lyrics, 'Keep these words');
  assert.equal(f.target(), f.vocal);
  assert.equal(state().commandHistory.past.length, 0);
});
