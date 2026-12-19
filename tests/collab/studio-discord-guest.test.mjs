import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { StudioDiscordTickets } from '../../src/utils/studioDiscordTickets.ts';

const snapshot={projectTitle:'Disposable Discord Guest Test',bpm:110,timeSigNum:4,timeSigDen:4,
  keyRoot:'C',keyScale:'Major',totalBars:16,loopEnabled:false,loopStartBeat:0,loopEndBeat:16,
  notebook:{sections:[],mixes:[]},tracks:[
    {id:'audio-track',kind:'audio',name:'Track',index:0,inputSource:'None',recordArm:false,
      inputMonitor:false,inserts:[],sends:[],automationLanes:[],color:'#222222'}
  ],regions:[],sourceBeats:[],
  referenceTrack:{loaded:false,activeB:false,name:'',filePath:'',integratedLufs:0,mixIntegratedLufs:0,
    autoLoudnessMatch:false,gainOffsetDb:0}};
const hash='a'.repeat(64);
const wavDraft={snapshot,audio:{descriptor:{assetId:'sha256:'+hash,regionId:'clip-one',trackId:'audio-track',
  sha256:hash,byteLength:56,frameCount:2,sampleRate:48000,channels:2,bitsPerSample:24},
  clip:{id:'clip-one',trackId:'audio-track',name:'Clip',startBeat:0,durationBeats:1,offsetBeats:0,
    clipGainDb:0,fadeInBeats:0,fadeInCurve:0,fadeOutBeats:0,fadeOutCurve:0,crossfadeOutBeats:0,
    color:'#222222',muted:false},regionIndex:0}};
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const tokenPattern=/^dj1\.[A-Za-z0-9_-]{32}$/;

const unit=new StudioDiscordTickets();
const nativeOwner={};
const first=unit.issue('one',nativeOwner,1000);
assert.match(first.ticket,tokenPattern);
assert.equal(first.expiresAt-first.issuedAt,90000);
assert.equal(unit.take(first.ticket+'\n',1001),null);
assert.equal(unit.take(first.ticket,first.expiresAt),null);
for(let i=0;i<5;i++) assert.ok(unit.issue('one',nativeOwner,first.expiresAt+i));
assert.equal(unit.issue('one',nativeOwner,first.expiresAt+6),null);
unit.revoke(nativeOwner);
for(let i=0;i<3;i++) assert.ok(unit.issue('one',nativeOwner,first.expiresAt+10+i));
assert.equal(unit.issue('one',nativeOwner,first.expiresAt+20),null);
const second=unit.issue('two',{},first.expiresAt+20);
assert.equal(unit.take(second.ticket,first.expiresAt+21).roomId,'two');
assert.equal(unit.take(second.ticket,first.expiresAt+22),null);

async function withServer(enabled, checks) {
  const env={...process.env,NODE_ENV:'production',PORT:'0',HOST:'127.0.0.1',
    MONOLITH_STUDIO_ENABLED:'1',MONOLITH_STUDIO_DISCORD_INVITES:enabled?'1':'',
    MONOLITH_TURN_SECRET:'temporary-local-1234567890-abcdef',MONOLITH_TURN_URLS:'turn:relay.invalid',
    MONOLITH_STUN_URLS:'',MONOLITH_COLLAB_ORIGINS:''};
  const child=spawn(process.execPath,['--import','tsx','server.ts'],{env,stdio:['ignore','pipe','inherit']});
  const sockets=[];
  try {
    const base=await new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>reject(Error('Timeout starting signaling')),8000);
      let buffer='';
      child.stdout.on('data',chunk=>{
        buffer+=chunk.toString();
        const match=buffer.match(/running on (http:\/\/127\.0\.0\.1:\d+)/);
        if(match){clearTimeout(timeout);resolve(match[1]);}
      });
      child.once('exit',code=>{clearTimeout(timeout);reject(Error('Server exited: '+code));});
      child.once('error',error=>{clearTimeout(timeout);reject(error);});
    });
    const room=async()=>{
      const res=await fetch(base+'/api/collab/sessions',{method:'POST',headers:{Origin:'http://tauri.localhost',
        'content-type':'application/json'},body:JSON.stringify({snapshot})});
      assert.equal(res.status,201);
      return (await res.json()).roomCode;
    };
    function peer(hello){
      const ws=new WebSocket(base.replace(/^http:/,'ws:')+'/ws/collab',{origin:'http://tauri.localhost'});
      sockets.push(ws);
      ws.on('error',()=>{});
      const received=[], queue=[];
      ws.on('message',m=>{const msg=JSON.parse(m.toString());received.push(msg);queue.push(msg);});
      let closeCode;
      ws.on('close',code=>{closeCode=code;});
      const send=(msg)=>ws.send(JSON.stringify(msg));
      ws.once('open',()=>send(hello));
      async function take(type,want=()=>true){
        const until=Date.now()+2500;
        while(Date.now()<until){
          const i=queue.findIndex(msg=>msg.type===type && want(msg));
          if(i>=0)return queue.splice(i,1)[0];
          await sleep(5);
        }
        throw Error('Missing server frame: '+type);
      }
      async function close(){
        const until=Date.now()+2500;
        while(closeCode===undefined&&Date.now()<until)await sleep(5);
        return closeCode;
      }
      return {ws,send,take,close,received};
    }
    const ordinary=(roomCode,displayName,resumeToken)=>peer({type:'room:join',roomCode,displayName,assetProtocol:2,resumeToken});
    const guest=(ticket,extra={})=>peer({type:'room:join-discord',ticket,displayName:'Discord Guest',...extra});
    await checks({room,ordinary,guest});
  } finally {
    for(const ws of sockets)ws.terminate();
    child.kill();
    if(child.exitCode===null&&child.signalCode===null) await once(child,'exit');
  }
}

await withServer(false,async({room,ordinary,guest})=>{
  const host=ordinary(await room(),'Host');
  await host.take('room:init');
  host.send({type:'room:discord-ticket',requestId:'off'});
  assert.equal((await host.take('room:discord-ticket-denied')).requestId,'off');
  assert.equal(await guest('dj1.'+'0'.repeat(32)).close(),1008);
});

await withServer(true,async({room,ordinary,guest})=>{
  const code=await room();
  const host=ordinary(code,'Host');
  const hostInit=await host.take('room:init');
  const ordinaryGuest=ordinary(code,'Ordinary Guest');
  const regularInit=await ordinaryGuest.take('room:init');
  ordinaryGuest.send({type:'room:discord-ticket',requestId:'unauthorized'});
  await ordinaryGuest.take('room:discord-ticket-denied');
  async function mint(requestId,publisher=host){
    publisher.send({type:'room:discord-ticket',requestId});
    const grant=await publisher.take('room:discord-ticket',msg=>msg.requestId===requestId);
    assert.match(grant.ticket,tokenPattern);
    assert.equal(grant.expiresAt-grant.issuedAt,90000);
    return grant.ticket;
  }
  const one=await mint('one');
  assert.equal(await guest(one,{roomCode:code}).close(),1008); // wrong shape must not consume grant
  const a=guest(one),b=guest(one);
  const winner=await Promise.race([a.take('room:init-discord').then(init=>({client:a,other:b,init})),
    b.take('room:init-discord').then(init=>({client:b,other:a,init}))]);
  assert.equal(await winner.other.close(),1008);
  const {client,init}=winner;
  assert.match(init.roomId,/^studio_[0-9a-f]{24}$/);
  assert.equal(init.peers.find(p=>p.id===init.peerId).isHost,false);
  assert.deepEqual(Object.keys(init).sort(),['peerId','peers','roomId','snapshot','type','version']);
  assert.equal(init.peers.find(p=>p.id===init.peerId).assetProtocol,undefined);
  client.send({type:'room:discord-ticket',requestId:'scoped'});
  await client.take('room:discord-ticket-denied');
  const offer={description:{type:'offer',sdp:'v=0\r\n'}};
  host.send({type:'rtc:signal',targetPeerId:init.peerId,signal:offer});
  host.send({type:'cursor:move',cursor:null,sequence:1,excludePeerIds:[init.peerId]});
  await client.take('cursor:moved');
  assert.ok(!client.received.some(msg=>msg.type==='rtc:signal'));
  client.send({type:'rtc:signal',targetPeerId:regularInit.peerId,signal:offer});
  client.send({type:'cursor:move',cursor:null,sequence:1,excludePeerIds:[regularInit.peerId]});
  await ordinaryGuest.take('cursor:moved',msg=>msg.peerId===init.peerId);
  assert.ok(!ordinaryGuest.received.some(msg=>msg.type==='rtc:signal'));
  const wavOffer=(targetPeerId, offerId)=>({type:'asset:offer',targetPeerId,offerId:offerId.repeat(32),draft:wavDraft});
  // Positive control distinguishes a denied scoped transfer from a broken WAV fixture.
  host.send(wavOffer(init.peerId,'a'));
  client.send(wavOffer(regularInit.peerId,'b'));
  host.send(wavOffer(regularInit.peerId,'c'));
  const grant=(await ordinaryGuest.take('asset:offer')).grant;
  assert.equal(grant.ref.offerId,'c'.repeat(32));
  client.send({type:'asset:answer',ref:grant.ref,decision:'accept'});
  client.send({type:'ping',ts:19});
  await client.take('pong');
  assert.ok(!client.received.some(msg=>msg.type==='asset:offer'));
  assert.ok(!host.received.some(msg=>msg.type==='asset:answer'));
  ordinaryGuest.send({type:'asset:answer',ref:grant.ref,decision:'decline'});
  assert.equal((await host.take('asset:answer')).decision,'decline');

  client.send({type:'state:patch',baseVersion:1,operationId:'tempo',label:'Tempo',delta:{bpm:124}});
  assert.equal((await client.take('state:ack')).version,2);
  assert.equal((await host.take('state:updated')).delta.bpm,124);
  const revoke=await mint('revoke');
  host.send({type:'room:discord-ticket-revoke'});
  await host.take('room:discord-ticket-revoked');
  assert.equal(await guest(revoke).close(),1008);
  const full=await mint('room-full');
  const extras=[];
  for(let i=0;i<3;i++){const extra=ordinary(code,'Extra '+i);await extra.take('room:init');extras.push(extra);}
  assert.equal(await guest(full).close(),1013);
  extras[0].ws.close();
  await host.take('peer:left');
  assert.equal(await guest(full).close(),1008); // a valid request in a full room is also consumed
  const stale=await mint('host-replaced');
  const replacement=ordinary(code,'Same Host',hostInit.resumeToken);
  assert.equal((await replacement.take('room:init')).peerId,hostInit.peerId);
  assert.equal(await client.close(),4003);
  assert.equal(await guest(stale).close(),1008);
  const newTicket=await mint('host-left',replacement);
  const again=guest(newTicket);
  const againInit=await again.take('room:init-discord');
  const outstanding=await mint('unused',replacement);
  replacement.ws.close();
  assert.equal(await again.close(),4003);
  const event=await ordinaryGuest.take('peer:left',msg=>msg.peerId===hostInit.peerId && msg.peers.some(p=>p.isHost));
  assert.ok(event.peers.every(p=>p.id!==againInit.peerId));
  assert.equal(await guest(outstanding).close(),1008);
  for(const msg of [...client.received,...again.received]) {
    const wire=JSON.stringify(msg);
    for(const secret of [code,hostInit.resumeToken,hostInit.roomEpoch,one,newTicket]) assert.ok(!wire.includes(secret));
    assert.ok(!wire.includes('"resumeToken"')&&!wire.includes('"iceServers"'));
  }
});
console.log('PASS native Discord guest capability: default-off, authorization, single-use/race, lifetime and bounds, revocation/host changes, six seats, confined authenticated WSS edits and cursors, no reusable credentials or relay/asset authority.');
