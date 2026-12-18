// Run against the actual production-mode Node server, with ephemeral bind port.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { WebSocket } from 'ws';

const TURN_SECRET='local-test-value-abcdefghijklmnopqrstuvwxyz';
const child=spawn(process.execPath,['--import','tsx','server.ts'],{
  env:{...process.env,NODE_ENV:'production',PORT:'0',HOST:'127.0.0.1',
    MONOLITH_STUDIO_ENABLED:'1',MONOLITH_TURN_SECRET:TURN_SECRET,
    MONOLITH_TURN_URLS:'turn:relay.monolith.invalid?transport=udp,turns:relay.monolith.invalid?transport=tcp',
    MONOLITH_STUN_URLS:'stun:stun.monolith.invalid',MONOLITH_COLLAB_ORIGINS:''},
  stdio:['ignore','pipe','inherit'],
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
const sockets=[];
function client(code,name,resumeToken) {
  const ws=new WebSocket(base.replace(/^http:/,'ws:')+'/ws/collab',{origin:'http://tauri.localhost'});
  sockets.push(ws);
  const incoming=[];
  ws.on('message',m=>incoming.push(JSON.parse(m.toString())));
  ws.on('open',()=>ws.send(JSON.stringify({type:'room:join',roomCode:code,displayName:name,resumeToken})));
  function send(m){ws.send(JSON.stringify(m));}
  async function take(type,n=700){ for(let i=0;i<n;i+=5){const at=incoming.findIndex(x=>x.type===type); if(at>=0) return incoming.splice(at,1)[0];await new Promise(r=>setTimeout(r,5));}throw Error('Missing '+type); }
  return {ws,incoming,take,send};
}
async function room(snapshot) {
  const r=await fetch(base+'/api/collab/sessions',{method:'POST',headers:{Origin:'http://tauri.localhost','content-type':'application/json'},body:JSON.stringify({snapshot})});
  assert.equal(r.status,201);assert.equal(r.headers.get('access-control-allow-origin'),'http://tauri.localhost');assert.equal(r.headers.get('cache-control'),'no-store');
  return (await r.json()).roomCode;
}
try {
  const bad=await fetch(base+'/api/collab/sessions',{method:'POST',headers:{Origin:'https://attacker.invalid'}});
  assert.equal(bad.status,403);
  const promise=await fetch(base+'/api/collab/sessions',{method:'POST',headers:{Origin:'http://tauri.localhost','content-type':'application/json'},body:JSON.stringify({snapshot:{bpm:90}})});
  assert.equal(promise.status,400);
  const snapshot={projectTitle:'Disposable Test',bpm:110,timeSigNum:4,timeSigDen:4,keyRoot:'C',keyScale:'Major',
    totalBars:16,loopEnabled:false,loopStartBeat:0,loopEndBeat:16,notebook:{sections:[],mixes:[]},
    tracks:[],regions:[],sourceBeats:[],referenceTrack:{loaded:false,activeB:false,name:'',filePath:'',
      integratedLufs:0,mixIntegratedLufs:0,autoLoudnessMatch:false,gainOffsetDb:0}};
  const code=await room(snapshot);assert.match(code,/^MONO-[A-F0-9]{24}$/);
  const a=[]; for(let i=0;i<6;i++){const c=client(code,'Peer '+i); c.identity=await c.take('room:init');assert.equal(c.identity.peers.length,i+1);a.push(c);}
  assert.equal(a[0].identity.peers[0].isHost,true);
  const seventh=client(code,'Waitlist');assert.match((await seventh.take('error')).message,/six/);
  const unknown=client('MONO-000000000000000000000000','Unknown');assert.match((await unknown.take('error')).message,/expired/);
  const b=client(await room(snapshot),'Other Room');b.identity=await b.take('room:init');
  const relay=a[0].identity.iceServers[1];assert.match(relay.username,/^\d+:peer_/);
  assert.equal(relay.credential,createHmac('sha1',TURN_SECRET).update(relay.username).digest('base64'));
  const offer={description:{type:'offer',sdp:'v=0\r\n'}};
  a[0].send({type:'rtc:signal',targetPeerId:a[1].identity.peerId,signal:offer,fromPeerId:'spoof'});
  assert.deepEqual(await a[1].take('rtc:signal'),{type:'rtc:signal',fromPeerId:a[0].identity.peerId,signal:offer});
  a[0].send({type:'rtc:signal',targetPeerId:b.identity.peerId,signal:offer});
  a[0].send({type:'rtc:signal',targetPeerId:a[1].identity.peerId,signal:{...offer,candidate:null}});
  a[0].send({type:'rtc:signal',targetPeerId:a[1].identity.peerId,signal:{candidate:null}});assert.deepEqual((await a[1].take('rtc:signal')).signal,{candidate:null});
  assert.equal(b.incoming.some(m=>m.type==='rtc:signal'),false);assert.equal(a[2].incoming.some(m=>m.type==='rtc:signal'),false);
  const cursor={viewportX:0.32,viewportY:0.67,viewArea:'timeline',timelineBeat:18,trackId:'track-1',trackRelY:0.34};
  a[3].send({type:'cursor:move',cursor,selectedTrackId:'track-1',sequence:1,excludePeerIds:[a[2].identity.peerId]});
  const pointer=await a[0].take('cursor:moved');
  assert.equal(pointer.peerId,a[3].identity.peerId);assert.equal(pointer.name,'Peer 3');assert.deepEqual(pointer.cursor,cursor);
  await a[1].take('cursor:moved');
  assert.equal(a[2].incoming.some(m=>m.type==='cursor:moved'),false);
  a[3].send({type:'cursor:move',cursor,sequence:1});
  a[3].send({type:'cursor:move',cursor:null,sequence:2});
  const clear=await a[0].take('cursor:moved');assert.equal(clear.sequence,2);assert.equal(clear.cursor,null);assert.equal(clear.selectedTrackId,null);
  assert.equal((await a[2].take('cursor:moved')).cursor,null);
  const patch={type:'state:patch',baseVersion:1,operationId:'op-1',label:'Tempo',delta:{bpm:123}};
  a[0].send(patch);assert.deepEqual(await a[0].take('state:ack'),{type:'state:ack',version:2,operationId:'op-1'});
  for(const c of a.slice(1)){assert.deepEqual((await c.take('state:updated')).delta,{bpm:123});}
  a[0].send(patch);assert.equal((await a[0].take('state:ack')).version,2);
  a[1].send({...patch,operationId:'op-2',delta:{bpm:135}});assert.equal((await a[1].take('state:resync')).snapshot.bpm,123);
  a[1].send({...patch,baseVersion:2,delta:{bpm:135}});assert.equal((await a[1].take('state:resync')).snapshot.bpm,123);
  a[1].send({type:'state:sync-request'});assert.equal((await a[1].take('state:resync')).reason,'requested');
  a[1].send({type:'state:patch',baseVersion:2,operationId:'bad-state',label:'Hidden local path',
    delta:{referenceTrack:{...snapshot.referenceTrack,filePath:'PRIVATE.wav'}}});
  const refused=await a[1].take('error');assert.ok(!JSON.stringify(refused).includes('PRIVATE'));
  a[1].send({type:'state:sync-request'});assert.equal((await a[1].take('state:resync')).version,2);

  const host=a[0], guest=a[4];
  assert.match(guest.identity.resumeToken,/^[A-Za-z0-9_-]{32}$/);
  assert.equal(JSON.stringify(guest.identity.peers).includes(guest.identity.resumeToken),false);
  const replaced=client(code,'Guest Resumed',guest.identity.resumeToken);
  assert.equal((await replaced.take('room:init')).peerId,guest.identity.peerId);
  const otherToken=client(code,'Cross-room resume',b.identity.resumeToken);
  assert.match((await otherToken.take('error')).message,/expired/);
  host.ws.close();
  for(;;){const left=await a[1].take('peer:left');if(left.peerId===host.identity.peerId){assert.equal(left.peers[0].isHost,true);break;}}
  const returned=client(code,'Host Reconnected',host.identity.resumeToken);
  assert.equal((await returned.take('room:init')).peerId,host.identity.peerId);
  returned.ws.close();
  for(;;){const left=await a[1].take('peer:left');if(left.peerId===host.identity.peerId)break;}
  const newMember=client(code,'Replacement');assert.equal((await newMember.take('room:init')).peers.length,6);
  console.log('PASS six participants, seventh rejection, reconnect after one leaves, name ownership and host promotion, exact targeted RTC forwarding, candidate validation, cross-room rejection, relay HMAC, origin and snapshot rejection, named cursor/fallback exclusion/clear, ordered edit/CAS, retry idempotency, resync, stable authenticated resume and stale socket replacement.');
} finally { for (const ws of sockets) ws.terminate(); child.kill(); }
