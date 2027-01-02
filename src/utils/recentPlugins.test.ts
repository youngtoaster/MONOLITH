import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialRegions, createInitialTracks, DEFAULT_EXTERNAL_PLUGINS } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';
import {
  MAX_RECENT_PLUGINS,
  recentPluginKey,
  recordRecentPlugin,
  resolveRecentPlugins,
} from './recentPlugins';

const state = useDawStore.getState;

function resetStore() {
  useDawStore.setState({
    tracks: createInitialTracks(),
    regions: createInitialRegions(),
    externalPlugins: DEFAULT_EXTERNAL_PLUGINS,
    recentPlugins: [],
    copiedFxChain: null,
    selectedTrackId: 'trk_vox',
    selectedTrackIds: ['trk_vox'],
    openPluginWindows: [],
  });
}

test('recordRecentPlugin maintains a deduplicated list of the last 6 plugins in MRU order', () => {
  const kinds = ['sculpt-eq', 'glue-comp', 'warmth', 'de-esser', 'horizon-reverb', 'echocraft-delay', 'clamp-limiter'] as const;
  let list = [] as ReturnType<typeof recordRecentPlugin>;
  for (let i = 0; i < kinds.length; i++) {
    list = recordRecentPlugin(
      list,
      { type: 'stock', kind: kinds[i], name: kinds[i], category: 'Test' },
      1000 + i,
    );
  }
  assert.equal(list.length, MAX_RECENT_PLUGINS);
  assert.equal(list[0].type, 'stock');
  assert.equal((list[0] as { kind: string }).kind, 'clamp-limiter');
  assert.equal(list.some((e) => e.type === 'stock' && e.kind === 'sculpt-eq'), false);

  // Re-adding an earlier entry moves it cleanly to index 0 without duplicating
  list = recordRecentPlugin(list, { type: 'stock', kind: 'warmth', name: 'warmth', category: 'Tone' }, 2000);
  assert.equal(list.length, 6);
  assert.equal((list[0] as { kind: string }).kind, 'warmth');

  const resolved = resolveRecentPlugins(list, DEFAULT_EXTERNAL_PLUGINS);
  assert.equal(resolved.length, 6);
  assert.equal(resolved[0].type, 'stock');
  assert.equal(resolved[0].stock.kind, 'warmth');
  assert.equal(recentPluginKey(list[0]), 'stock:warmth');
});

test('adding stock and 3rd-party plugins tracks last 6 recently used and supports duplicate, move, A/B, reset & chain copy', () => {
  resetStore();

  const stockSequence = ['sculpt-eq', 'glue-comp', 'warmth', 'de-esser', 'horizon-reverb', 'echocraft-delay'] as const;
  for (const kind of stockSequence) {
    state().addStockPlugin('trk_vox', kind);
  }
  assert.equal(state().recentPlugins.length, 6);
  assert.equal((state().recentPlugins[0] as { kind: string }).kind, 'echocraft-delay');

  // Adding a 3rd-party VST3 evicts the oldest of the 6 and promotes the VST3 first
  const ext = {
    id: 'ext_waves_ssl',
    uid: 'WAVES-SSL-E',
    name: 'SSL E-Channel Stereo',
    vendor: 'Waves',
    format: 'VST3' as const,
    category: 'EQ' as const,
    path: 'C:\\Program Files\\Common Files\\VST3\\WaveShell1-VST3 14.0_x64.vst3',
    sandboxed: false,
    hasNativeGui: true,
    version: '14.0',
  };
  useDawStore.setState({ externalPlugins: [ext] });
  state().addExternalPlugin('trk_vox', ext);
  assert.equal(state().recentPlugins.length, 6);
  assert.equal(state().recentPlugins[0].type, 'external');
  assert.equal(state().recentPlugins[0].name, ext.name);
  assert.equal(resolveRecentPlugins(state().recentPlugins, [ext])[0].type, 'external');

  // Duplicate, reorder up/down, A/B state switch & Reset to defaults on trk_drums
  state().addStockPlugin('trk_drums', 'warmth');
  const added = state().tracks.find((t) => t.id === 'trk_drums')!.inserts.at(-1)!;
  state().setPluginParam('trk_drums', added.id, 'drivePct', 84);
  state().duplicatePlugin('trk_drums', added.id);
  const insertsAfterDup = state().tracks.find((t) => t.id === 'trk_drums')!.inserts;
  const dup = insertsAfterDup.at(-1)!;
  assert.equal(dup.params.drivePct, 84);

  // Move duplicate up 1 slot
  state().movePluginStep('trk_drums', dup.id, -1);
  const reordered = state().tracks.find((t) => t.id === 'trk_drums')!.inserts;
  assert.equal(reordered[reordered.length - 2].id, dup.id);

  // Switch A/B snapshot and reset defaults
  state().applyPluginSnapshot('trk_drums', dup.id, { params: { ...dup.params, drivePct: 12 } });
  assert.equal(
    state().tracks.find((t) => t.id === 'trk_drums')!.inserts.find((p) => p.id === dup.id)?.params.drivePct,
    12,
  );
  state().resetPluginDefaults('trk_drums', dup.id);
  assert.equal(
    state().tracks.find((t) => t.id === 'trk_drums')!.inserts.find((p) => p.id === dup.id)?.params.drivePct,
    28,
  );

  // Copy FX chain and paste onto another track
  state().copyFxChain('trk_drums');
  const beforePasteCount = state().tracks.find((t) => t.id === 'trk_pad')!.inserts.length;
  const srcCount = state().tracks.find((t) => t.id === 'trk_drums')!.inserts.length;
  state().pasteFxChain('trk_pad');
  assert.equal(state().tracks.find((t) => t.id === 'trk_pad')!.inserts.length, beforePasteCount + srcCount);

  state().clearRecentPlugins();
  assert.equal(state().recentPlugins.length, 0);
});
