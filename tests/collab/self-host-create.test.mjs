import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { WebSocket } from 'ws';

// These are short-lived test credentials only, not checked-in example keys.
const key = randomBytes(32).toString('base64url');
const wrong = randomBytes(32).toString('base64url');
const invalidConfig = 'invalid-' + randomBytes(8).toString('hex');
const snapshot = { projectTitle:'Disposable Host Gate Test', bpm:110, timeSigNum:4, timeSigDen:4,
  keyRoot:'C', keyScale:'Major', totalBars:16, loopEnabled:false, loopStartBeat:0, loopEndBeat:16,
  notebook:{sections:[],mixes:[]}, tracks:[], regions:[], sourceBeats:[],
  referenceTrack:{loaded:false,activeB:false,name:'',filePath:'',integratedLufs:0,mixIntegratedLufs:0,
    autoLoudnessMatch:false,gainOffsetDb:0} };

function launch(config) {
  const env = {...process.env, NODE_ENV:'production', HOST:'127.0.0.1', PORT:'0',
    MONOLITH_STUDIO_ENABLED:'1', MONOLITH_TURN_URLS:'', MONOLITH_TURN_SECRET:'', MONOLITH_COLLAB_ORIGINS:''};
  if (config === undefined) delete env.MONOLITH_SELF_HOST_CREATE_KEY;
  else env.MONOLITH_SELF_HOST_CREATE_KEY = config;
  const child = spawn(process.execPath, ['--import','tsx','server.ts'], {env, stdio:['ignore','pipe','pipe']});
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  return {child, output:()=>output, exited:once(child,'exit')};
}

async function withServer(config, test) {
  const run = launch(config), sockets = [];
  try {
    let base;
    for(let i=0;i<8000&&!base;i+=20) {
      base = run.output().match(/running on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
      if (!base) await wait(20);
    }
    assert.ok(base, 'Server did not listen');
    const request = (body, extra = {}) => fetch(base + '/api/collab/sessions', {
      method:'POST',
      headers:{Origin:'http://tauri.localhost','content-type':'application/json',...extra},
      body:typeof body === 'string' ? body : JSON.stringify(body)
    });
    async function join(roomCode, displayName) {
      const socket = new WebSocket(base.replace(/^http:/,'ws:')+'/ws/collab',{origin:'http://tauri.localhost'});
      sockets.push(socket);
      socket.on('error',()=>{});
      socket.once('open',()=>socket.send(JSON.stringify({type:'room:join',roomCode,displayName})));
      const [raw] = await once(socket,'message',{signal:AbortSignal.timeout(3000)});
      return JSON.parse(raw.toString());
    }
    await test({base, request, join});
  } finally {
    for (const socket of sockets) socket.terminate();
    run.child.kill();
    await run.exited;
    assert.ok(!run.output().includes(key) && !run.output().includes(wrong),
      'Configured/submitted credentials must not appear in process output');
  }
}

await withServer(key, async ({base, request, join}) => {
  const health = await fetch(base + '/api/health');
  assert.equal(health.headers.get('cache-control'),'no-store');
  assert.deepEqual(await health.json(),{ok:true,rooms:0,hostCreateKeyRequired:true});
  // More than the ordinary room creation rate budget: invalid attempts must
  // neither create rooms nor lock out a valid request from the same host.
  for (const body of [undefined,null,{hostKey:wrong},{hostKey:key+'\n'},{hostKey:['not a string']},
    ...Array.from({length:13},()=>({hostKey:wrong})), '{"hostKey":"'+key+'",broken'.toString()]) {
    const denied = await request(body);
    assert.equal(denied.status,403);
    assert.equal(denied.headers.get('cache-control'),'no-store');
    assert.deepEqual(await denied.json(),{error:'A valid host key is required.'});
  }
  const onlyHeader = await request({snapshot}, {'x-host-key':key});
  assert.equal(onlyHeader.status,403);
  assert.equal((await (await fetch(base+'/api/health')).json()).rooms,0);
  const created = await request({snapshot,hostKey:key});
  assert.equal(created.status,201);
  const room = await created.json();
  assert.match(room.roomCode,/^MONO-[A-F0-9]{24}$/);
  const host = await join(room.roomCode,'Host');
  const guest = await join(room.roomCode,'Friend');
  assert.equal(host.type,'room:init');
  assert.equal(host.peers.find(p=>p.id===host.peerId).isHost,true);
  assert.equal(guest.type,'room:init');
  assert.equal(guest.peers.find(p=>p.id===guest.peerId).isHost,false);
  assert.equal(guest.peers.length,2);
  assert.equal(guest.snapshot.projectTitle,snapshot.projectTitle);
  for (const m of [room,host,guest]) {
    const wire = JSON.stringify(m);
    assert.ok(!wire.includes(key) && !wire.includes('hostKey'));
  }
});

await withServer(undefined, async ({base,request}) => {
  assert.deepEqual(await (await fetch(base+'/api/health')).json(),{ok:true,rooms:0});
  assert.equal((await request({snapshot})).status,201);
  assert.equal((await request({snapshot,hostKey:wrong})).status,201);
});

for (const config of ['',invalidConfig]) {
  const run = launch(config);
  const timeout = setTimeout(()=>run.child.kill(),8000);
  try {
    const [code] = await run.exited;
    assert.notEqual(code,0);
    assert.match(run.output(),/MONOLITH_SELF_HOST_CREATE_KEY must contain/);
    assert.ok(!run.output().includes(invalidConfig));
  } finally { clearTimeout(timeout); }
}
console.log('PASS optional host-create gate: uniform credential denial, no leakage or lockout, stock compatibility, and private two-user WebSocket room.');
