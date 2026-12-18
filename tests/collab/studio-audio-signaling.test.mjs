// Run against the actual production-mode Node server, with ephemeral bind port.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';

// Child-only controllable clock tests lease expiry without a production test hook.
const clockHook=Buffer.from(`
  const nativeNow=Date.now.bind(Date);
  let offset=0;
  Date.now=()=>nativeNow()+offset;
  process.on('message',message=>{
    if(message?.type!=='move-test-clock') return;
    offset=message.offset;
    process.send({type:'test-clock-moved'});
  });
`).toString('base64');
const child=spawn(process.execPath,['--import','tsx','--import','data:text/javascript;base64,'+clockHook,'server.ts'],{
  env:{...process.env,NODE_ENV:'production',PORT:'0',HOST:'127.0.0.1',
    MONOLITH_STUDIO_ENABLED:'1',MONOLITH_TURN_SECRET:'',MONOLITH_TURN_URLS:'',MONOLITH_STUN_URLS:'',
    MONOLITH_COLLAB_ORIGINS:''},
  stdio:['ignore','pipe','inherit','ipc'],
});
const base=await new Promise((resolve,reject)=>{
  const timeout=setTimeout(()=>{child.kill();reject(new Error('Signaling server did not start.'));},8_000);
  let output='';
  child.stdout.on('data',data=>{
    output+=data.toString();
    const match=output.match(/running on (http:\/\/127\.0\.0\.1:\d+)/);
    if(match){clearTimeout(timeout); resolve(match[1]);}
  });
  child.once('exit',status=>{clearTimeout(timeout);reject(new Error('Server exited: '+status));});
  child.once('error',error=>{clearTimeout(timeout);reject(error);});
});
const snapshot={projectTitle:'Disposable Studio',bpm:120,timeSigNum:4,timeSigDen:4,keyRoot:'C',keyScale:'Major',
totalBars:16,loopEnabled:false,loopStartBeat:0,loopEndBeat:16,tracks:[
  {id:'audio-track',kind:'audio',name:'Track',index:0,inputSource:'None',recordArm:false,inputMonitor:false,inserts:[],sends:[],automationLanes:[],color:'#222222'}
],regions:[],sourceBeats:[],referenceTrack:{loaded:false,activeB:false,name:'',filePath:'',integratedLufs:0,mixIntegratedLufs:0,autoLoudnessMatch:false,gainOffsetDb:0}};
const hash='a'.repeat(64);
const draft={snapshot:{...snapshot,tracks:snapshot.tracks.map(t=>Object.fromEntries(Object.entries(t).reverse()))},
audio:{descriptor:{assetId:'sha256:'+hash,regionId:'clip-one',trackId:'audio-track',sha256:hash,byteLength:56,frameCount:2,sampleRate:48000,channels:2,bitsPerSample:24},
clip:{id:'clip-one',trackId:'audio-track',name:'Clip',startBeat:0,durationBeats:1,offsetBeats:0,clipGainDb:0,fadeInBeats:0,fadeInCurve:0,fadeOutBeats:0,fadeOutCurve:0,crossfadeOutBeats:0,color:'#222222',muted:false},regionIndex:0}};
const wait=(ms)=>new Promise(r=>setTimeout(r,ms));
async function moveClock(offset) {
  await new Promise((resolve,reject)=>{
    const deadline=setTimeout(()=>reject(Error('Test clock did not acknowledge.')),2_000);
    child.once('message',msg=>{
      clearTimeout(deadline);
      if(msg?.type==='test-clock-moved') resolve(); else reject(Error('Unexpected clock response.'));
    });
    child.send({type:'move-test-clock',offset});
  });
}
const sockets=[];
async function room() {
  const response=await fetch(base+'/api/collab/sessions',{method:'POST',headers:{'content-type':'application/json'}, body:JSON.stringify({snapshot})});
  assert.equal(response.status,201);
  return (await response.json()).roomCode;
}
async function connect(roomCode, displayName, assetProtocol=2, resumeToken) {
  const ws=new WebSocket(base.replace(/^http:/,'ws:')+'/ws/collab');
  sockets.push(ws); const messages=[];
  ws.on('message',b=>messages.push(JSON.parse(b.toString())));
  ws.once('open',()=>ws.send(JSON.stringify({type:'room:join',roomCode,displayName,assetProtocol,resumeToken})));
  const send=(v)=>ws.send(JSON.stringify(v));
  const take=async(type)=>{for(let i=0;i<100;i++){const pos=messages.findIndex(m=>m.type===type);
    if(pos>=0)return messages.splice(pos,1)[0];await wait(10);}throw new Error(displayName+' missing '+type);};
  const has=(type)=>messages.some(m=>m.type===type);
  return {ws,send,take,has,init:await take('room:init')};
}
const makeOffer=(peer,id,value=draft)=>({type:'asset:offer',targetPeerId:peer.init.peerId,offerId:id.repeat(32),draft:value});
const makeAnswer=(ref,decision='accept')=>({type:'asset:answer',ref,decision});
try {
  const code=await room(), otherCode=await room();
  const host=await connect(code,'Host'), guest=await connect(code,'Guest'), observer=await connect(code,'Observer'),
    legacy=await connect(code,'Legacy',1), external=await connect(otherCode,'Other Room');
  assert.match(host.init.roomEpoch,/^[0-9a-f]{32}$/);
  assert.equal(guest.init.roomEpoch,host.init.roomEpoch);assert.notEqual(external.init.roomEpoch,host.init.roomEpoch);
  assert.equal(guest.init.peers.find(p=>p.id===host.init.peerId).assetProtocol,2);
  assert.equal(legacy.init.peers.find(p=>p.id===legacy.init.peerId).assetProtocol,undefined);
  guest.send(makeOffer(observer,'1'));
  host.send(makeOffer(legacy,'2'));
  host.send(makeOffer(external,'3'));
  host.send({...makeOffer(guest,'4'),offerId:'4'.repeat(32)+'\n'});
  host.send(makeOffer(guest,'5',{...draft,audio:{...draft.audio,clip:{...draft.audio.clip,wavPath:'/private/path.wav'}}}));
  host.send(makeOffer(guest,'6',{...draft,snapshot:{...draft.snapshot,bpm:121}}));
  host.ws.send(Buffer.from(JSON.stringify(makeOffer(guest,'7'))));
  host.send(makeOffer(guest,'a'));
  const offered=await guest.take('asset:offer'), ref=offered.grant.ref;
  assert.equal(offered.fromPeerId,host.init.peerId);
  assert.deepEqual(ref,{roomCode:code,roomEpoch:host.init.roomEpoch,revision:1,peerId:host.init.peerId,offerId:'a'.repeat(32)});
  assert.ok(offered.grant.expiresAt>Date.now() && offered.grant.expiresAt-Date.now()<=120_000);
  assert.doesNotMatch(JSON.stringify(offered),/private|wavPath|resumeToken/);
  await wait(60);assert.equal(observer.has('asset:offer')||legacy.has('asset:offer')||external.has('asset:offer')||guest.has('asset:offer'),false);
  observer.send(makeAnswer(ref));external.send(makeAnswer(ref));
  guest.send(makeAnswer({...ref,revision:0}));guest.send(makeAnswer({...ref,roomCode:otherCode}));
  guest.send(makeAnswer({...ref,roomEpoch:external.init.roomEpoch}));guest.send(makeAnswer({...ref,peerId:guest.init.peerId}));
  host.send(makeOffer(guest,'b'));
  await wait(80);assert.equal(host.has('asset:answer'),false);assert.equal(guest.has('asset:offer'),false);
  guest.send(makeAnswer(ref));
  const answered=await host.take('asset:answer');
  assert.deepEqual(answered,{type:'asset:answer',fromPeerId:guest.init.peerId,ref,decision:'accept'});
  guest.send(makeAnswer(ref));host.send(makeOffer(guest,'a'));
  host.send(makeOffer(guest,'b'));
  const stale=(await guest.take('asset:offer')).grant.ref;assert.equal(stale.offerId,'b'.repeat(32));
  host.send({type:'state:patch',baseVersion:1,operationId:'rev-seq',label:'Tempo',delta:{bpm:123}});
  assert.equal((await host.take('state:ack')).version,2);await guest.take('state:updated');
  guest.send(makeAnswer(stale));
  const current={...draft,snapshot:{...draft.snapshot,bpm:123}};
  host.send(makeOffer(guest,'c',current));
  const oldSocket=(await guest.take('asset:offer')).grant.ref;
  const replaced=await connect(code,'Guest',2,guest.init.resumeToken);
  assert.equal(replaced.init.roomEpoch,host.init.roomEpoch);assert.equal(replaced.init.peerId,guest.init.peerId);assert.equal(replaced.init.version,2);
  replaced.send(makeAnswer(oldSocket));
  host.send(makeOffer(replaced,'d',current));
  const next=(await replaced.take('asset:offer')).grant.ref;assert.equal(next.offerId,'d'.repeat(32));assert.equal(next.revision,2);
  await wait(80);assert.equal(host.has('asset:answer'),false);
  replaced.send(makeAnswer(next,'decline'));assert.equal((await host.take('asset:answer')).decision,'decline');
  host.ws.close();
  for(;;){const event=await observer.take('peer:left');if(event.peerId===host.init.peerId){assert.equal(event.peers[0].isHost,true);break;}}
  const validPromotedOffer=makeOffer(replaced,'f',current);
  // Observer becomes current host here because Guest's active resume moved it to the end of roster.
  assert.equal((await connect(code,'Additional')).init.peers.find(p=>p.id===observer.init.peerId).isHost,true);
  // Verify the old host's offer ID cannot be reused by a promoted host, then obtain a fresh grant.
  observer.send(makeOffer(replaced,'d',current));
  observer.send(validPromotedOffer);
  const promoted=(await replaced.take('asset:offer')).grant.ref;
  assert.equal(promoted.offerId,'f'.repeat(32));assert.equal(promoted.peerId,observer.init.peerId);
  await moveClock(121_000);
  replaced.send(makeAnswer(promoted));
  observer.send(validPromotedOffer);
  await wait(80);assert.equal(observer.has('asset:answer'),false);assert.equal(replaced.has('asset:offer'),false);
  await moveClock(0);

  // The five previously accepted IDs remain spent for the life of the room.
  // Repeated declines release active leases, but do not evade the room quota.
  for(let n=0;n<251;n++){
    const offerId=(n+256).toString(16).padStart(32,'0');
    observer.send({...makeOffer(replaced,'f',current),offerId});
    const consumed=(await replaced.take('asset:offer')).grant.ref;
    assert.equal(consumed.offerId,offerId);
    replaced.send(makeAnswer(consumed,'decline'));
    assert.equal((await observer.take('asset:answer')).ref.offerId,offerId);
  }
  observer.send({...makeOffer(replaced,'f',current),offerId:'1'.repeat(32)});
  observer.send({type:'ping',ts:100});
  await observer.take('pong');
  await wait(40);assert.equal(replaced.has('asset:offer'),false);
  console.log('PASS targeted live audio grants: capability, exact membership/host/recipient, stable epoch, semantic draft, no paths/binary, answer replay/forgery, revision, replacement, host promotion, timed expiry, and bounded replay-safe room offer quota.');
} finally { for(const ws of sockets) ws.terminate(); child.kill(); }
