import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialRegions, createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import type { PluginInstance } from '../types/daw';
import { engineBridge, type MixSessionSyncPayload } from './tauriBridge';

const state = useDawStore.getState;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const effect = (id: string): PluginInstance => ({
  id, kind: 'external', name: 'Gain ' + id, vendor: 'Fixture', externalFormat: 'CLAP',
  externalUid: 'fixture', externalPath: id + '.clap', stateChunkB64: 'b2xk',
  externalParams: { 7: 0.375 }, params: {}, mode: 'Stereo', bypass: false, sidechainSourceId: null,
});

async function studio(t: test.TestContext) {
  const tracks = createInitialTracks().map(track => ({ ...track, inserts: [] as PluginInstance[] }));
  const [first, second, keep] = tracks;
  const a = { ...effect('A'), sidechainSourceId: second.id };
  const b = effect('B');
  const c = effect('C');
  const d = effect('D');
  first.inserts = [a, b];
  second.inserts = [c];
  keep.inserts = [d];
  first.groupId = second.groupId = keep.groupId = 'B';
  first.outputBusId = 'aux_fx';
  first.sends = [{ id: 'send', targetBusId: 'aux_fx', levelDb: -16, preFader: true, enabled: true }];
  const regions = createInitialRegions().filter(region => region.kind === 'midi');
  const live = new Map<string, { value: number; chunk: string }>();
  const missing = new Set<string>();
  const captures: string[] = [];
  const graphs: MixSessionSyncPayload[] = [];
  const writes: string[] = [];
  let hold: string | undefined;
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const localId = (id: string) => id.slice(id.lastIndexOf(':') + 1);
  engineBridge.beginPluginSession();
  useDawStore.setState({
    ...useDawStore.getInitialState(), tracks, regions, sourceBeats: [],
    currentBundleDir: 'Original.mono', projectNamedByUser: true,
  }, true);
  engineBridge.bindStateProvider(() => ({ ...state(), bundleDir: state().currentBundleDir, playheadBeats: 0 }));
  const replacement = state().exportMonoBundleJson('Replacement');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: {
    async invoke(cmd: string, args: {
      slotId: string; payload: MixSessionSyncPayload; spec: Record<string, unknown>; finishEditing: boolean;
    }) {
      switch (cmd) {
        case 'sync_daw_session': {
          graphs.push(args.payload);
          const slots = new Set<string>();
          for (const track of args.payload.tracks) for (const insert of track.inserts) {
            const id = localId(insert.id);
            if (!insert.external || missing.has(id)) continue;
            slots.add(id);
            if (!live.has(id)) live.set(id, {
              value: insert.external.param_overrides[7], chunk: insert.external.state_chunk_b64,
            });
          }
          for (const id of live.keys()) if (!slots.has(id)) live.delete(id);
          return;
        }
        case 'get_external_plugin_params': {
          const current = live.get(localId(args.slotId));
          assert.ok(current);
          return { editor_closed: args.finishEditing, parameters: [{ id: 7, read_only: false, value_normalized: current.value }] };
        }
        case 'snapshot_external_plugin':
        case 'capture_logic_plugin': {
          const id = localId(args.slotId);
          captures.push(id);
          if (hold === id) await gate;
          const current = live.get(id);
          return current ? { ...args.spec, state_chunk_b64: current.chunk, param_overrides: { 7: current.value } } : null;
        }
        case 'save_project_bundle':
        case 'save_edit_recovery':
        case 'workspace_save_project_as':
          writes.push(cmd);
          assert.fail('Track history must not write project files');
      }
    },
  } } });
  t.after(async () => {
    resume();
    await tick();
    state().clearToast();
    engineBridge.beginPluginSession();
    Reflect.deleteProperty(globalThis, 'window');
  });
  await engineBridge.syncSession(true);
  return {
    first, second, keep, live, missing, captures, graphs, writes, replacement, resume,
    watch: (effect: PluginInstance) => engineBridge.openExternalPluginEditor(effect.id, effect),
    pause: (id: string) => { hold = id; },
  };
}

test('Duplicate snapshots only the source inserts and creates independent live hosts', async t => {
  const f = await studio(t);
  f.live.set('A', { value: 0.625, chunk: 'QQ==' });
  f.live.set('B', { value: 0.5, chunk: 'Qg==' });
  await state().duplicateTrack(f.first.id, false);
  const copy = state().tracks[1];
  assert.deepEqual(f.captures, ['A', 'B']);
  assert.deepEqual(copy.inserts.map(p => p.stateChunkB64), ['QQ==', 'Qg==']);
  assert.deepEqual(copy.inserts.map(p => p.externalParams?.[7]), [0.625, 0.5]);
  assert.equal(copy.inserts[0].sidechainSourceId, f.second.id);
  assert.notEqual(copy.inserts[0].id, 'A');
  assert.equal(f.first.inserts[0].stateChunkB64, 'b2xk');
  await engineBridge.syncSession(true);
  const slot = copy.inserts[0].id;
  assert.deepEqual(f.live.get(slot), f.live.get('A'));
  f.live.set(slot, { value: 0.8, chunk: 'RQ==' });
  await state().undo();
  await tick();
  assert.equal(f.live.has(slot), false);
  assert.equal(f.live.get('A')?.value, 0.625);
  await state().redo();
  await tick();
  assert.equal(f.live.get(slot)?.value, 0.8);
  assert.equal(f.live.get('A')?.value, 0.625);
  assert.deepEqual(f.writes, []);
});

test('a late plug-in snapshot cannot duplicate a track into a replacement project', async t => {
  const f = await studio(t);
  f.pause('A');
  const pending = state().duplicateTrack(f.first.id, true);
  await tick();
  assert.ok(f.captures.includes('A'));
  assert.ok(state().importMonoBundleJson(f.replacement).ok);
  const replacement = state();
  f.resume();
  await pending;
  assert.equal(state().tracks, replacement.tracks);
  assert.equal(state().regions, replacement.regions);
  assert.equal(state().commandHistory, replacement.commandHistory);
});

test('Delete track preserves the latest presets of every removed insert without editing the source snapshot', async t => {
  const f = await studio(t);
  await f.watch(f.first.inserts[0]);
  f.live.set('A', { value: 0.625, chunk: 'QQ==' });
  f.live.set('B', { value: 0.375, chunk: 'Qg==' });
  f.live.set('D', { value: 0.82, chunk: 'RA==' });
  const initialRegions = state().regions;
  await state().deleteTrack(f.first.id);
  await tick();
  assert.deepEqual(f.captures, ['A', 'B']);
  assert.deepEqual([...f.live.keys()].sort(), ['C', 'D']);
  assert.equal(f.live.get('D')?.value, 0.82);
  assert.equal(state().tracks.some(track => track.id === f.first.id), false);
  assert.equal(state().regions.some(region => region.trackId === f.first.id), false);
  assert.equal(state().commandHistory.past.length, 1);
  const entry = state().commandHistory.past.at(-1);
  assert.ok(entry?.kind === 'session');
  assert.deepEqual(entry.before.tracks[0].inserts.map(p => p.stateChunkB64), ['QQ==', 'Qg==']);
  assert.equal(f.first.inserts[0].stateChunkB64, 'b2xk');
  state().undo();
  await tick();
  const restored = state().tracks[0];
  assert.equal(restored.groupId, 'B');
  assert.equal(restored.outputBusId, 'aux_fx');
  assert.deepEqual(restored.sends, f.first.sends);
  assert.equal(restored.inserts[0].sidechainSourceId, f.second.id);
  assert.deepEqual(state().regions, initialRegions);
  assert.equal(f.live.get('A')?.value, 0.625);
  assert.equal(f.live.get('B')?.chunk, 'Qg==');
  assert.equal(f.live.get('D')?.value, 0.82);
  assert.deepEqual(f.writes, []);
});

test('multi-track deletion is one Undo, keeps an unavailable preset offline, and Redo retains a newer knob', async t => {
  const f = await studio(t);
  f.missing.add('B');
  f.live.delete('B');
  f.live.set('A', { value: 0.625, chunk: 'QQ==' });
  f.live.set('C', { value: 0.5, chunk: 'Qw==' });
  await state().deleteSelectedTracks([f.first.id, f.second.id, 'master', 'outdated', f.first.id]);
  await tick();
  assert.deepEqual(f.captures, ['A', 'B', 'C']);
  assert.equal(state().undoLabel, 'Delete 2 Tracks');
  assert.equal(state().commandHistory.past.length, 1);
  assert.deepEqual([...f.live.keys()], ['D']);
  assert.equal(state().tracks.some(track => track.id === 'master'), true);
  state().undo();
  await tick();
  assert.equal(f.live.get('A')?.value, 0.625);
  assert.equal(f.live.get('C')?.value, 0.5);
  assert.equal(f.live.has('B'), false);
  assert.deepEqual(state().tracks[0].inserts[1], f.first.inserts[1]);
  f.live.set('C', { value: 0.75, chunk: 'Qw==' });
  await state().redo();
  await tick();
  state().undo();
  await tick();
  assert.deepEqual(f.captures, ['A', 'B', 'C', 'A', 'B', 'C']);
  assert.equal(f.live.get('C')?.value, 0.75);
  assert.deepEqual(f.writes, []);
});

test('multi-track deletion is canceled if a previously live insert died after another was captured', async t => {
  const f = await studio(t);
  await f.watch(f.second.inserts[0]);
  f.live.delete('C');
  const before = state();
  const graphCount = f.graphs.length;
  await state().deleteSelectedTracks([f.first.id, f.second.id]);
  await tick();
  assert.deepEqual(f.captures, ['A', 'B', 'C']);
  assert.equal(state().tracks, before.tracks);
  assert.equal(state().regions, before.regions);
  assert.equal(state().commandHistory, before.commandHistory);
  assert.equal(f.graphs.length, graphCount);
  assert.match(state().toastMessage!, /Tracks kept.*Undo.*Gain C/);
  assert.deepEqual(f.writes, []);
});

for (const action of ['edit', 'replace'] as const) {
  test('a late track capture cannot mutate the session after ' + action, async t => {
    const f = await studio(t);
    f.pause('A');
    const pending = state().deleteTrack(f.first.id);
    await tick();
    assert.deepEqual(f.captures, ['A']);
    if (action === 'edit') state().setLyrics('Keep this newer line');
    else assert.ok(state().importMonoBundleJson(f.replacement).ok);
    const current = state();
    f.resume();
    await pending;
    await tick();
    assert.equal(state().tracks, current.tracks);
    assert.equal(state().regions, current.regions);
    assert.equal(state().commandHistory, current.commandHistory);
    assert.equal(state().notebook.lyrics, current.notebook.lyrics);
    assert.deepEqual(f.writes, []);
  });
}
