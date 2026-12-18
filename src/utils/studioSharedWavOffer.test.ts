import test from 'node:test';
import assert from 'node:assert/strict';
import {
  StudioWavOfferController, STUDIO_WAV_OFFER_MAX_LEASE_MS,
  type StudioWavPeerContext,
} from './studioSharedWavOffer';
import { makeSharedWavDraft, expectedSharedWavRelativePath } from './studioSharedWav';
import type { TimelineRegion, Track } from '../types/daw';
import type { DawHistorySnapshot } from './commandHistory';

const wavTrack = { id:'audio', index:0, kind:'audio', name:'Audio', inputSource:'None', outputBusId:'master',
  recordArm:false,inputMonitor:false, sends:[],inserts:[],automationLanes:[] } as unknown as Track;
const clip: TimelineRegion = { id:'clip',trackId:wavTrack.id,kind:'audio',name:'Vox',startBeat:1,durationBeats:4,
  offsetBeats:0,clipGainDb:-2,fadeInBeats:0,fadeOutBeats:0,fadeInCurve:0,fadeOutCurve:0,crossfadeOutBeats:0,
  muted:false,color:'#8877AA',wavPath:'audio/only-local.wav' };
const snapshot: DawHistorySnapshot = { projectTitle:'Studio', bpm:120,timeSigNum:4,timeSigDen:4,
  keyRoot:'C',keyScale:'Major',totalBars:16,loopEnabled:false,loopStartBeat:0,loopEndBeat:16,
  tracks:[wavTrack],regions:[clip],sourceBeats:[],
  referenceTrack:{loaded:false,activeB:false,name:'',filePath:'',integratedLufs:0,mixIntegratedLufs:0,
    autoLoudnessMatch:false,gainOffsetDb:0} };
const sha256='b'.repeat(64);
const format={sha256,byteLength:56,frameCount:2,sampleRate:48000,channels:2,bitsPerSample:24};
const descriptor={...format,assetId:'sha256:'+sha256,regionId:clip.id,trackId:wavTrack.id};
const receipt={...format,wavRelativePath:expectedSharedWavRelativePath(sha256)!};
const at=1_750_000_000_000;
const room={roomCode:'Studio-6',roomEpoch:'epochA',revision:10,localPeerId:'me',peerIds:['me','host','peer-3','peer-4','peer-5','peer-6']};
const ref={roomCode:room.roomCode,roomEpoch:room.roomEpoch,revision:room.revision,peerId:'host',offerId:'a'.repeat(32)};
const source={roomCode:room.roomCode,roomEpoch:room.roomEpoch,peerId:'host'};
const proof={offerId:ref.offerId,sha256,byteLength:56};
const message=()=>({ref,expiresAt:at+1000,draft:makeSharedWavDraft(snapshot,descriptor)!});
function start() {
  let now=at, timer:(()=>void)|null=null;
  const c=new StudioWavOfferController({now:()=>now,schedule:(_ms,fn)=>{timer=fn;return()=>{timer=null}}});
  assert.ok(c.updateRoom(room));
  return {c, advance:(ms:number)=>{now+=ms}, expire:()=>timer?.()};
}

test('room, peer, exact offer ID and guest acceptance must all be bound before any stage',()=>{
  const {c}=start();
  const nullSource=undefined as unknown as StudioWavPeerContext;
  assert.equal(c.receiveOffer(nullSource,message()),false);
  for(const impostor of [{...source,peerId:'peer-3'}, {...source,peerId:'unknown'},
    {...source,roomEpoch:'epochB'}, {...source,roomCode:'Studio-7'}]) {
    assert.equal(c.receiveOffer(impostor,message()),false);
  }
  assert.equal(c.receiveOffer(source,{...message(),ref:{...ref,revision:9}}),false);
  assert.equal(c.receiveOffer(source,{...message(),ref:{...ref,peerId:'me'}}),false);
  assert.ok(c.receiveOffer(source,message()));
  assert.equal(c.view()?.phase,'offered');
  assert.equal(c.beginStage(source,ref,proof),null);
  assert.equal(c.accept({...ref,offerId:'c'.repeat(32)}),false);
  assert.ok(c.accept(ref)); assert.equal(c.accept(ref),false);
  assert.equal(c.beginStage(nullSource,ref,proof),null);
  assert.equal(c.beginStage({...source,peerId:'peer-3'},ref,proof),null);
  assert.equal(c.beginStage({...source,roomEpoch:'epochB'},ref,proof),null);
  assert.equal(c.beginStage(source,{...ref,revision:9},proof),null);
  assert.equal(c.beginStage(source,ref,{sha256,byteLength:56}),null);
  assert.equal(c.beginStage(source,ref,{...proof,offerId:'c'.repeat(32)}),null);
  assert.equal(c.beginStage(source,ref,{...proof,sha256:'c'.repeat(64)}),null);
  assert.equal(c.beginStage(source,ref,{...proof,byteLength:57}),null);
  const g=c.beginStage(source,ref,proof); assert.ok(g);
  assert.equal(c.beginStage(source,ref,proof),null);
  assert.equal(c.mayStage({...g}),false); // structure is not capability identity
  assert.equal(c.completeStage({...g},receipt),false);
  assert.equal(c.mayStage(g),true);
});

test('receipt must match accepted descriptor and materializes that snapshot once, not remote replacement data',()=>{
  const {c}=start();
  const m=message();
  assert.ok(c.receiveOffer(source,m));
  m.draft.audio.clip.name='mutated after authorization';
  m.draft.snapshot.projectTitle='mutated after authorization';
  assert.ok(c.accept(ref));
  const g=c.beginStage(source,ref,proof); assert.ok(g);
  assert.equal(c.takeReady(g),null);
  assert.ok(c.completeStage(g,receipt));
  assert.equal(c.mayStage(g),false);
  assert.equal(c.completeStage(g,receipt),false);
  assert.equal(c.takeReady({...g}),null);
  const ready=c.takeReady(g);
  assert.ok(ready);
  assert.equal(ready.projectTitle,'Studio');
  assert.equal(ready.regions[0].name,'Vox');
  assert.equal(ready.regions[0].wavPath,receipt.wavRelativePath);
  assert.equal(c.takeReady(g),null);
  assert.equal(c.receiveOffer(source,message()),false);
});

test('invalid local attestation aborts, never becomes ready, and cannot be replayed',()=>{
  const {c}=start();
  assert.ok(c.receiveOffer(source,message()) && c.accept(ref));
  const g=c.beginStage(source,ref,proof); assert.ok(g);
  assert.equal(c.completeStage(g,{...receipt,wavRelativePath:'audio/forged.wav'}),false);
  assert.equal(g.signal.aborted,true);
  assert.equal(c.takeReady(g),null);
  assert.equal(c.completeStage(g,receipt),false);
  assert.equal(c.receiveOffer(source,message()),false);
});

test('reject late first arrivals, invalid lease, and staged fills after authority expiration even before timer runs',()=>{
  const {c,advance}=start();
  assert.equal(c.receiveOffer(source,{...message(),expiresAt:at}),false);
  assert.equal(c.receiveOffer(source,{...message(),expiresAt:at+STUDIO_WAV_OFFER_MAX_LEASE_MS+1}),false);
  assert.ok(c.receiveOffer(source,message()) && c.accept(ref));
  const g=c.beginStage(source,ref,proof); assert.ok(g);
  advance(1000);
  assert.equal(c.completeStage(g,receipt),false);
  assert.equal(c.mayStage(g),false);
  assert.equal(g.signal.aborted,true);
  assert.equal(c.receiveOffer(source,{...message(),expiresAt:at+2000}),false);
});

test('explicit cancel, peer cancellation and monotonic revision/membership changes abort exactly the live grant',()=>{
  for (const kind of ['local','peer','expired-timer','slot-lost','revision','disconnect','new-epoch']) {
    const {c,expire}=start();
    assert.ok(c.receiveOffer(source,message()) && c.accept(ref));
    const g=c.beginStage(source,ref,proof); assert.ok(g);
    assert.equal(c.cancel({...ref,offerId:'c'.repeat(32)}),false);
    assert.equal(c.cancelFromPeer({...source,peerId:'peer-3'},ref),false);
    assert.equal(c.updateRoom({...room,revision:9}),false);
    assert.ok(c.mayStage(g));
    switch (kind) {
      case 'local': assert.ok(c.cancel(ref)); break;
      case 'peer': assert.ok(c.cancelFromPeer(source,ref)); break;
      case 'expired-timer': expire(); break;
      case 'slot-lost': assert.ok(c.updateRoom({...room,peerIds:['me','peer-3']})); break;
      case 'revision': assert.ok(c.updateRoom({...room,revision:11})); break;
      case 'disconnect': assert.ok(c.updateRoom(null)); break;
      case 'new-epoch': assert.ok(c.updateRoom({...room,roomEpoch:'epochB'})); break;
    }
    assert.equal(g.signal.aborted,true,kind);
    assert.equal(c.completeStage(g,receipt),false,kind);
    assert.equal(c.takeReady(g),null,kind);
  }
});

test('a staged receipt received just before peer departure cannot apply to desktop afterwards',()=>{
  const {c}=start();
  assert.ok(c.receiveOffer(source,message()) && c.accept(ref));
  const g=c.beginStage(source,ref,proof); assert.ok(g);
  assert.ok(c.completeStage(g,receipt));
  assert.ok(c.updateRoom({...room,peerIds:['me','peer-6']}));
  assert.equal(g.signal.aborted,true);
  assert.equal(c.takeReady(g),null);
});

test('reconnecting with the same room epoch does not revive accepted/revoked or expired offers',()=>{
  const {c}=start();
  assert.ok(c.receiveOffer(source,message()) && c.accept(ref));
  assert.ok(c.updateRoom(null));
  assert.ok(c.updateRoom(room));
  assert.equal(c.receiveOffer(source,message()),false);
  assert.equal(c.beginStage(source,ref,proof),null);
  const fresh={...ref,offerId:'d'.repeat(32)};
  assert.ok(c.receiveOffer(source,{...message(),ref:fresh}));
  assert.equal(c.beginStage(source,fresh,{...proof,offerId:fresh.offerId}),null);
});
