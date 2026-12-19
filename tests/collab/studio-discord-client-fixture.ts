import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { connect } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocket as FixtureSocket } from 'ws';
import { RealtimeCollabClient } from '../../src/engine/collabClient';
import { StudioDiscordJoin } from '../../src/utils/studioDiscordJoin';
import type { DawHistorySnapshot } from '../../src/utils/commandHistory';

const hostName = 'native-discord.studio.invalid';
const dir = mkdtempSync(join(tmpdir(), 'studio-discord-e2e-'));
const keyFile = join(dir, 'tls.key');
const certFile = join(dir, 'tls.pem');
const snapshot: DawHistorySnapshot = {
  projectTitle: 'Synthetic Studio', bpm: 110, timeSigNum: 4, timeSigDen: 4, keyRoot: 'C', keyScale: 'Major',
  totalBars: 16, loopEnabled:false, loopStartBeat:0, loopEndBeat:16, notebook:{sections:[],mixes:[]},
  tracks:[], regions:[], sourceBeats:[], referenceTrack: { loaded: false, activeB:false, name:'', filePath:'',
    integratedLufs:0, mixIntegratedLufs:0, autoLoudnessMatch:false, gainOffsetDb:0 },
};
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj',
  '/CN='+hostName, '-addext', 'subjectAltName=DNS:'+hostName, '-keyout',keyFile,'-out',certFile], {stdio:'ignore'});
const key = readFileSync(keyFile);
const cert = readFileSync(certFile);
const proxy = createServer({key, cert}, (_r, res) => res.writeHead(404).end());
const child = spawn(process.execPath, ['--import','tsx','server.ts'], {
  env: {...process.env, NODE_ENV:'production', HOST:'127.0.0.1', PORT:'0',
    MONOLITH_STUDIO_ENABLED:'1', MONOLITH_STUDIO_DISCORD_INVITES:'1'},
  stdio:['ignore','pipe','inherit'],
});
const childExit = once(child,'exit');
const testingSockets = new Set<FixtureSocket>();
let h: RealtimeCollabClient | undefined;
let g: RealtimeCollabClient | undefined;
try {
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Studio signaling did not start.')), 7500);
    let buf = '';
    child.stdout.on('data', chunk => {
      buf += chunk.toString();
      const match = buf.match(/running on http:\/\/127\.0\.0\.1:(\d+)/);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
  });
  proxy.on('upgrade', (req, downstream, prelude) => {
    if (req.url !== '/ws/collab') { downstream.destroy(); return; }
    const upstream = connect(port, '127.0.0.1', () => {
      const pairs = req.rawHeaders.reduce<string[]>((a, x, i) => {
        if (i % 2 === 0) a.push(x + ': ' + req.rawHeaders[i+1]);
        return a;
      }, []);
      upstream.write('GET /ws/collab HTTP/1.1\r\n' + pairs.join('\r\n') + '\r\n\r\n');
      upstream.write(prelude);
      downstream.pipe(upstream).pipe(downstream);
    });
    upstream.on('error', () => downstream.destroy());
    downstream.on('error', () => upstream.destroy());
    downstream.on('close', () => upstream.destroy());
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy,'listening');
  const localAddr = proxy.address();
  if (!localAddr || typeof localAddr !== 'object') throw Error('No TLS endpoint.');
  const origin = new URL('https://'+hostName+':'+localAddr.port);
  class TrustedLocalWs extends FixtureSocket {
    constructor(url: URL) {
      assert.equal(url.host, origin.host);
      super(url.href, { ca: cert, origin:'http://tauri.localhost', lookup(host, options, callback) {
        if (host !== hostName) throw Error('Unexpected connection destination.');
        if (options.all) callback(null, [{address:'127.0.0.1',family:4}]);
        else callback(null, '127.0.0.1', 4);
      } });
      testingSockets.add(this);
      this.once('close', () => testingSockets.delete(this));
    }
  }
  Object.defineProperty(globalThis,'WebSocket',{ configurable:true, value:TrustedLocalWs });
  const post = await fetch('http://127.0.0.1:'+port+'/api/collab/sessions',{
    method:'POST', headers:{'Origin':'http://tauri.localhost','Content-Type':'application/json'},
    body:JSON.stringify({snapshot}),
  });
  assert.equal(post.status,201);
  const {roomCode}=await post.json();
  h = new RealtimeCollabClient(origin);
  g = new RealtimeCollabClient(origin);
  let local = snapshot;
  let guestInit = false;
  let hostTempo = 0;
  h.bind({getLocalSnapshot:()=>snapshot,onRoomInit(){},onStatusChange(){},onCursorMoved(){},onPeersChange(){},
    onRemoteStateUpdated: ({snapshot:changed})=>{hostTempo=changed.bpm;}});
  g.bind({getLocalSnapshot:()=>local,onStatusChange(){},onCursorMoved(){},onPeersChange(){},onRemoteStateUpdated(){},
    onRoomInit(payload){assert.equal(payload.roomCode,null);assert.equal(payload.inviteUrl,null);guestInit=true;}});
  await h.joinSession(roomCode,'Host');
  const grant = await h.requestDiscordGuestTicket();
  assert.ok(grant);
  const controller = new StudioDiscordJoin(origin.origin);
  assert.equal(controller.receive(grant.ticket,true),true);
  assert.equal(testingSockets.size,1);
  assert.equal(guestInit,false);
  assert.equal(await controller.confirm(()=>true, request=>g!.joinDiscordSession(request,'Guest')),true);
  assert.equal(guestInit,true);
  local={...snapshot,bpm:127};
  g.broadcastLocalState(local,'Tempo');
  const end = Date.now()+3000;
  while (hostTempo!==127 && Date.now()<end) await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(hostTempo,127);
  g.leaveSession();
  assert.equal(controller.receive(grant.ticket,true),true);
  assert.equal(await controller.confirm(()=>true, request=>g!.joinDiscordSession(request,'Guest')),false);
  console.log('PASS production Studio client/service: exact trusted WSS, explicit confirmation, one-use ticket, edit propagation and no reusable room code.');
} finally {
  h?.leaveSession();
  g?.leaveSession();
  for (const ws of testingSockets) ws.terminate();
  proxy.close();
  child.kill();
  await childExit;
  rmSync(dir,{recursive:true,force:true});
}
