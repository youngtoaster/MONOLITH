import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeStudioGraph } from './collabGraphMerge';
import type { TimelineRegion, Track } from '../types/daw';
import type { DawHistorySnapshot } from './commandHistory';
import { rebaseConcurrentSnapshot } from './collabReplica';

function track(id: string, index: number, kind: Track['kind'] = 'midi'): Track {
  return { id, index, kind, name:id, outputBusId:'master', faderDb:0, pan:0, inserts:[], sends:[] } as unknown as Track;
}
function clip(id: string, trackId: string): TimelineRegion {
  return { id, trackId, name:id, kind:'midi', startBeat:0, durationBeats:4 } as unknown as TimelineRegion;
}
const a=track('a',0), b=track('b',1), leftAux=track('aux-a',2,'aux'), rightAux=track('aux-b',3,'aux');
const x=clip('x','a'), y=clip('y','b');
const base={tracks:[a,b,leftAux,rightAux], regions:[x,y]};

test('disjoint mixer and region edits are retained from both peers in either direction', () => {
  const local={tracks:[{...a,faderDb:-8},b,leftAux,rightAux],regions:[{...x,startBeat:3},y]};
  const remote={tracks:[a,{...b,pan:0.3},leftAux,rightAux],regions:[x,{...y,durationBeats:12}]};
  const expected={tracks:[local.tracks[0],remote.tracks[1],leftAux,rightAux],regions:[local.regions[0],remote.regions[1]]};
  assert.deepEqual(mergeStudioGraph(base,local,remote),expected);
  assert.deepEqual(mergeStudioGraph(base,remote,local),expected);
  assert.equal(a.faderDb,0); assert.equal(y.durationBeats,4);
});

test('same entity changed differently collides; identical edit is already converged', () => {
  const one={...base,tracks:[{...a,pan:0.1},b,leftAux,rightAux]};
  const two={...base,tracks:[{...a,pan:0.2},b,leftAux,rightAux]};
  assert.equal(mergeStudioGraph(base,one,two),null);
  assert.deepEqual(mergeStudioGraph(base,one,one),one);
  const r1={...base,regions:[{...x,startBeat:2},y]}, r2={...base,regions:[{...x,startBeat:3},y]};
  assert.equal(mergeStudioGraph(base,r1,r2),null);
});

test('one reorder keeps its placement, but different concurrent reorders do not invent a result', () => {
  const local={...base,tracks:[{...b,index:0},{...a,index:1},leftAux,rightAux]};
  const remote={...base,tracks:[{...a,faderDb:-3},b,leftAux,rightAux]};
  assert.deepEqual(mergeStudioGraph(base,local,remote)?.tracks,
    [local.tracks[0],{...remote.tracks[0],index:1},leftAux,rightAux]);
  assert.equal(mergeStudioGraph(base,local,{...base,tracks:[a,b,rightAux,leftAux]}),null);
});

test('one added clip merges with an independent edit; unrelated structural inserts conflict conservatively', () => {
  const local={...base,regions:[x,y,clip('extra','a')]};
  const remote={...base,regions:[x,{...y,startBeat:6}]};
  assert.deepEqual(mergeStudioGraph(base,local,remote)?.regions,
    [x,remote.regions[1],local.regions[2]]);
  assert.equal(mergeStudioGraph(base,local,{...base,regions:[x,y,clip('other','b')]}),null);
});

test('reject delete against a new clip, send, output, sidechain, or an edit to the removed entity', () => {
  const deleted={...base,tracks:[a,b,rightAux]};
  const send={id:'send',targetBusId:leftAux.id,levelDb:-6,preFader:false,enabled:true};
  const sidechain={sidechainSourceId:leftAux.id} as Track['inserts'][number];
  for (const each of [{...a,outputBusId:leftAux.id},{...a,sends:[send]},{...a,inserts:[sidechain]}]) {
    assert.equal(mergeStudioGraph(base,deleted,{...base,tracks:[each,b,leftAux,rightAux]}),null);
  }
  assert.equal(mergeStudioGraph(base,deleted,{...base,tracks:[a,b,{...leftAux,faderDb:-6},rightAux]}),null);
  const deletedB={tracks:[a,leftAux,rightAux],regions:[x]};
  const noClipB={...base,regions:[x]};
  const created={...noClipB,regions:[x,clip('later','b')]};
  assert.equal(mergeStudioGraph(noClipB,deletedB,created),null);
});

test('reject cycles introduced only by combined routing, including aux sidechain keys', () => {
  const local={...base,tracks:[a,b,{...leftAux,outputBusId:rightAux.id},rightAux]};
  const remote={...base,tracks:[a,b,leftAux,{...rightAux,outputBusId:leftAux.id}]};
  assert.equal(mergeStudioGraph(base,local,remote),null);
  const key={kind:'glue-comp',bypass:false,sidechainSourceId:rightAux.id} as Track['inserts'][number];
  const feeding={...b,outputBusId:leftAux.id};
  const before={...base,tracks:[a,feeding,leftAux,rightAux]};
  const remoteKey={...before,tracks:[a,{...feeding,inserts:[key]},leftAux,rightAux]};
  const localSend={...before,tracks:[a,feeding,{...leftAux,outputBusId:rightAux.id},rightAux]};
  assert.ok(mergeStudioGraph(before,before,remoteKey));
  assert.ok(mergeStudioGraph(before,localSend,before));
  assert.equal(mergeStudioGraph(before,localSend,remoteKey),null);
});

test('rebase emits only local graph effects left against authority; collision keeps local draft untouched', () => {
  const common={...base, projectTitle:'Jam', bpm:120} as unknown as DawHistorySnapshot;
  const mine={...common,bpm:130,tracks:[{...a,faderDb:-4},b,leftAux,rightAux]};
  const theirs={...common,tracks:[a,{...b,pan:0.3},leftAux,rightAux]};
  assert.deepEqual(rebaseConcurrentSnapshot(common,mine,theirs),{conflicts:[],
    safeDelta:{bpm:130,tracks:[mine.tracks[0],theirs.tracks[1],leftAux,rightAux]}});
  const collision={...theirs,tracks:[{...a,faderDb:-2},theirs.tracks[1],leftAux,rightAux]};
  const saved=structuredClone(mine);
  assert.deepEqual(rebaseConcurrentSnapshot(common,mine,collision),{conflicts:['tracks'],safeDelta:{bpm:130}});
  assert.deepEqual(mine,saved);
});
