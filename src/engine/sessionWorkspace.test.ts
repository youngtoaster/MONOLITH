import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialRegions, createInitialTracks } from '../data/defaultSession';
import { useDawStore } from '../store/useDawStore';

test('session sections and mix balances survive project round-trip, recall and undo', () => {
  const state = useDawStore.getState;
  const channel = state().tracks[0];
  state().snapshotMix('Reference balance');
  state().captureSection('Chorus', false);
  const saved = state().exportMonoBundleJson();
  assert.equal(saved.session.notebook?.sections[0].end, state().loopEndBeat);
  assert.equal(state().importMonoBundleJson(JSON.stringify(saved)).ok, true);
  const mix = state().notebook.mixes[0];
  state().updateTrack(channel.id, {faderDb:-42,pan:0.27});
  state().recallMix(mix.id);
  assert.equal(state().tracks[0].faderDb,channel.faderDb);
  assert.equal(state().tracks[0].pan,channel.pan);
  state().undo();
  assert.equal(state().tracks[0].faderDb,-42);
  delete saved.session.notebook;
  state().importMonoBundleJson(JSON.stringify(saved));
  assert.deepEqual(state().notebook, { sections:[], mixes:[] });
});

test('stem crossfade aligns the incoming clip, survives save and undoes in one step', () => {
  const state = useDawStore.getState;
  useDawStore.setState({ tracks: createInitialTracks(), regions: createInitialRegions() });
  const [a,b] = state().regions.slice(0,2).map((r,i)=>({...r, kind:'audio' as const,trackId:state().tracks[i].id}));
  useDawStore.setState({regions:[a,b]});
  const length=Math.min(1,a.durationBeats,b.durationBeats);
  state().colorTrack(a.trackId,'#798aff');
  assert.equal(state().regions.find(r=>r.id===a.id)?.color,'#798aff');
  state().crossfadeClips(a.id,b.id,length,true);
  const saved=state().exportMonoBundleJson().regions;
  assert.equal(saved.find(r=>r.id===b.id)?.startBeat,a.startBeat+a.durationBeats-length);
  assert.equal(saved.find(r=>r.id===b.id)?.fadeInCurve,-1);
  assert.equal(saved.find(r=>r.id===a.id)?.fadeOutBeats,length);
  state().undo();
  assert.equal(state().regions.find(r=>r.id===b.id)?.startBeat,b.startBeat);
});

test('track presets restore nested vocal buses and separate plug-in instances into another project',async()=>{
  const {presetChannels,makeTrackPreset,applyTrackPreset}=await import('./trackPresets');
  const {createInitialTracks,createStockPlugin}=await import('../data/defaultSession');
  const source=createInitialTracks();
  const vocal=source.find(t=>t.kind==='audio')!, bus=source.find(t=>t.kind==='aux')!;
  const plate={...bus,id:'plate',name:'Plate',outputBusId:'master',sends:[]};
  bus.outputBusId=plate.id;
  const plugin={...createStockPlugin('gain'),kind:'external' as const,name:'Test effect',externalUid:'test-id',
    externalPath:'old.vst3',externalFormat:'VST3' as const,stateChunkB64:'cHJlc2V0',sidechainSourceId:bus.id};
  vocal.inserts=[plugin];vocal.outputBusId=bus.id;
  vocal.sends=[{id:'send',targetBusId:bus.id,levelDb:-9,preFader:true,enabled:true}];
  const from=[...source,plate];
  const p=makeTrackPreset('Lead vocal',presetChannels(from,vocal.id),from);
  const destination=createInitialTracks().map((t,i)=>({...t,id:'new'+i}));
  const target=destination.find(t=>t.kind==='audio')!;
  const installed={id:'test',uid:'test-id',name:'Test effect',path:'new.vst3',vendor:'Test',format:'VST3' as const,
    category:'Dynamics' as const,sandboxed:true,hasNativeGui:true,version:'1'};
  const result=applyTrackPreset(p,destination,target.id,[installed]);
  const applied=result.tracks.find(t=>t.id===target.id)!;
  const restoredBus=result.tracks.find(t=>t.id===applied.outputBusId)!;
  assert.equal(result.tracks.length,destination.length+2);
  assert.equal(applied.inserts[0].stateChunkB64,plugin.stateChunkB64);
  assert.equal(applied.inserts[0].externalPath,'new.vst3');
  assert.notEqual(applied.inserts[0].id,plugin.id);
  assert.equal(applied.inserts[0].sidechainSourceId,restoredBus.id);
  assert.equal(applied.sends[0].targetBusId,restoredBus.id);
  assert.equal(applied.sends[0].levelDb,-9);
  assert.equal(result.tracks.find(t=>t.id===restoredBus.outputBusId)?.name,'Plate');
  assert.equal(applied.inputSource,target.inputSource);
  assert.equal(result.notes.length,0);
});

test('applying grouped imported inserts keeps selected tracks independent and undoes as one change', async () => {
  const {createInitialTracks} = await import('../data/defaultSession');
  const {mapLogicInsert, replaceLogicAssignments} = await import('./logicMapping');
  const original = createInitialTracks();
  const gain = { Name: 'Gain', Manufacturer: 'EMAG', Subtype: 'gain', Setting: '', Slot: 1, Raw: '', GainDb: -2 };
  original[0].inserts = [mapLogicInsert(gain, '', [])];
  original[1].inserts = [mapLogicInsert({...gain, GainDb: -11}, '', [])];
  useDawStore.setState({ tracks: original, regions: [], selectedTrackId: original[0].id, selectedTrackIds: original.slice(0, 2).map(t => t.id) });
  const state = useDawStore.getState;
  state().applyImportedPluginAssignments(original, replaceLogicAssignments(original, gain, 'stock:gain', []));
  assert.deepEqual(state().tracks.slice(0, 2).map(t => t.inserts[0].params.gainDb), [-2, -11]);
  assert.equal(state().tracks[2], original[2]);
  const saved = state().exportMonoBundleJson();
  assert.deepEqual(saved.tracks.slice(0, 2).map(t => t.inserts[0].logicSource?.GainDb), [-2, -11]);
  state().undo();
  assert.deepEqual(state().tracks.slice(0, 2).map(t => t.inserts[0].logicRecall), ['unmatched', 'unmatched']);
});
