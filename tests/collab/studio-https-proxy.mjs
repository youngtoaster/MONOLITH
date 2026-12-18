// Production-mode signal + actual Caddy, restricted to a disposable local fixture.
// Deliberately not a Compose, public DNS/ACME, TURN, or Windows runtime test.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';

const name = 'studio.monolith.test';
const dir = await mkdtemp(path.join(tmpdir(), 'studio-proxy-qa-'));
const children = [];
const sockets = [];
function launch(binary, args, env) {
  const stdout = [];
  const process = spawn(binary, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  process.stdout.on('data', value => stdout.push(value.toString()));
  process.stderr.on('data', value => stdout.push(value.toString()));
  const stopped = new Promise(resolve => { process.once('error', resolve); process.once('exit', resolve); });
  children.push({process, stopped, stdout});
  return process;
}

async function leasePort() {
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}
async function waitFor(fn, label, until = Date.now() + 10_000) {
  while (Date.now() < until) {
    const value = fn();
    if (value) return value;
    await delay(25);
  }
  throw new Error('Timed out: ' + label);
}

function keyMaterial() {
  function openssl(...args) { execFileSync('openssl', args, {cwd:dir, stdio:'pipe'}); }
  openssl('req','-x509','-newkey','rsa:2048','-noenc','-sha256','-days','1',
    '-subj','/CN=MONOLITH disposable QA CA','-addext','basicConstraints=critical,CA:TRUE',
    '-addext','keyUsage=critical,keyCertSign,cRLSign','-keyout','ca.key','-out','ca.crt');
  openssl('req','-new','-newkey','rsa:2048','-noenc','-sha256',
    '-subj','/CN='+name,'-keyout','server.key','-out','server.csr');
  return writeFile(path.join(dir,'leaf.cnf'),
    'subjectAltName=DNS:'+name+'\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n').then(() => {
    openssl('x509','-req','-in','server.csr','-CA','ca.crt','-CAkey','ca.key','-CAcreateserial',
      '-days','1','-sha256','-extfile','leaf.cnf','-out','server.crt');
  });
}

const snapshot = {projectTitle:'Disposable HTTPS Test',bpm:110,timeSigNum:4,timeSigDen:4,keyRoot:'C',
  keyScale:'Major',totalBars:16,loopEnabled:false,loopStartBeat:0,loopEndBeat:16,
  notebook:{sections:[],mixes:[]},tracks:[],regions:[],sourceBeats:[],
  referenceTrack:{loaded:false,activeB:false,name:'',filePath:'',integratedLufs:0,mixIntegratedLufs:0,
    autoLoudnessMatch:false,gainOffsetDb:0}};

try {
  const port = await leasePort();
  const origin = 'https://' + name + ':' + port;
  const snapshotJSON = JSON.stringify({snapshot});
  await keyMaterial();
  const ca = await readFile(path.join(dir,'ca.crt'));
  // Only the fixture client resolves the test name, and only to the loopback proxy.
  function lookup(host, options, callback) {
    if (host !== name) return callback(new Error('Unexpected QA hostname'));
    if (options.all) return callback(null, [{address:'127.0.0.1',family:4}]);
    callback(null,'127.0.0.1',4);
  }
  function request(route, {method = 'GET', source, data, tls = {ca}} = {}) {
    return new Promise((resolve,reject) => {
      const req = https.request(new URL(route, origin),
        {lookup, agent:false, method, ...tls, headers:{
          ...(source ? {Origin:source} : {}),
          ...(data ? {'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)} : {}),
        }}, res => {
          const data = [];
          res.on('data', chunk => data.push(chunk));
          res.on('error',reject);
          res.on('end', () => resolve({status:res.statusCode, headers:res.headers, body:Buffer.concat(data).toString()}));
        });
      req.setTimeout(3000, () => req.destroy(new Error('Fixture HTTPS timeout')));
      req.on('error',reject);
      req.end(data);
    });
  }

  const signal = launch(process.execPath,['--import','tsx','server.ts'],{
    ...process.env,NODE_ENV:'production',HOST:'127.0.0.1',PORT:'0',
    MONOLITH_STUDIO_ENABLED:'1',MONOLITH_COLLAB_ORIGINS:origin,MONOLITH_TRUST_PROXY_HOPS:'1',
    MONOLITH_STUN_URLS:'',MONOLITH_TURN_URLS:'',MONOLITH_TURN_SECRET:'',
  });
  const signalLog = children.at(-1).stdout;
  const upstream = await waitFor(() => /running on http:\/\/(127\.0\.0\.1:\d+)/.exec(signalLog.join(''))?.[1],
    'production-mode signal listener');
  assert.equal(signal.exitCode,null);

  const deployed = await readFile('deploy/studio/Caddyfile','utf8');
  assert.equal(deployed.split('{$STUDIO_DOMAIN} {').length,2);
  assert.equal(deployed.split('reverse_proxy signal:3000 {').length,2);
  // Reuse production headers/proxy directives, changing only local fixture
  // address, upstream and test certificate. Do not request public ACME.
  const caddyfile = '{\n  admin off\n  auto_https disable_redirects\n}\n' + deployed
    .replace('{$STUDIO_DOMAIN} {', `${origin} {\n  bind 127.0.0.1\n  tls "${path.join(dir,'server.crt')}" "${path.join(dir,'server.key')}"`)
    .replace('reverse_proxy signal:3000 {', 'reverse_proxy '+upstream+' {');
  await writeFile(path.join(dir,'Caddyfile'),caddyfile);
  const caddy = launch(process.env.CADDY_BIN || 'caddy',
    ['run','--config',path.join(dir,'Caddyfile'),'--adapter','caddyfile'],
    {...process.env,XDG_DATA_HOME:dir,XDG_CONFIG_HOME:dir});
  const caddyLog = children.at(-1).stdout;
  await waitFor(() => caddyLog.join('').includes('serving initial configuration'), 'Caddy TLS listener');
  assert.equal(caddy.exitCode,null);

  await assert.rejects(request('/api/health',{tls:{}}), {code:'UNABLE_TO_VERIFY_LEAF_SIGNATURE'});
  await assert.rejects(request('/api/health',{tls:{ca,servername:'other.monolith.test'}}), {code:'EPROTO'});
  const health = await request('/api/health');
  assert.equal(health.status,200);
  assert.deepEqual(JSON.parse(health.body),{ok:true,rooms:0});
  for (const [route, marker] of [
    ['/', /<title>MONOLITH/],
    ['/studio-join.html', /id="open-monolith"/],
  ]) {
    const landing = await request(route);
    assert.equal(landing.status,200);
    assert.match(landing.body,marker);
    assert.equal(landing.headers['referrer-policy'],'no-referrer');
    assert.equal(landing.headers['x-content-type-options'],'nosniff');
  }
  const inviteScript = await request('/studio-join.js');
  assert.equal(inviteScript.status,200);
  assert.match(inviteScript.body,/monolith-studio:\/\/join/);
  const route = '/api/collab/sessions';
  const offOrigin = 'https://unexpected.monolith.test';
  assert.equal((await request(route,{method:'POST',source:offOrigin,data:snapshotJSON})).status,403);
  const created = await request(route,{method:'POST',source:origin,data:snapshotJSON});
  assert.equal(created.status,201);
  assert.equal(created.headers['access-control-allow-origin'],origin);
  assert.equal(created.headers['cache-control'],'no-store');
  const { roomCode } = JSON.parse(created.body);
  assert.ok(/^MONO-[A-F0-9]{24}$/.test(roomCode),'room creation returned a bearer');

  const wsUrl = origin.replace(/^https:/,'wss:') + '/ws/collab';
  function connect(source) {
    const ws = new WebSocket(wsUrl,{ca,lookup,origin:source,handshakeTimeout:3000});
    sockets.push(ws);
    // Socket errors are handled by the per-operation waiters where needed.
    ws.on('error',() => {});
    return ws;
  }
  const refused = connect(offOrigin);
  const [, rejected] = await once(refused,'unexpected-response',{signal:AbortSignal.timeout(3500)});
  assert.equal(rejected.statusCode,502); // Signal destroys forbidden upgrades; Caddy reports upstream EOF.
  // ws leaves response ownership with caller when an unexpected-response handler is present.
  rejected.resume();
  refused.terminate();

  async function join(displayName, code) {
    const ws = connect(origin);
    const inbox = [];
    ws.on('message',data => inbox.push(JSON.parse(data.toString())));
    await once(ws,'open',{signal:AbortSignal.timeout(3500)});
    ws.send(JSON.stringify({type:'room:join',displayName,roomCode:code}));
    return {ws,take: type => waitFor(() => {
      const index = inbox.findIndex(m => m.type === type);
      if (index >= 0) return inbox.splice(index,1)[0];
    }, type, Date.now()+3500)};
  }
  const absent = await join('Invalid Invite','MONO-000000000000000000000000');
  assert.match((await absent.take('error')).message,/expired/);
  const host = await join('QA Host',roomCode);
  const hostInit = await host.take('room:init');
  const guest = await join('QA Guest',roomCode);
  const guestInit = await guest.take('room:init');
  assert.equal(guestInit.peers.length,2);
  assert.equal(guestInit.peers[0].isHost,true);
  assert.ok(hostInit.peerId !== guestInit.peerId,'independent host and guest');
  assert.deepEqual(guestInit.peers.map(p => p.name),['QA Host','QA Guest']);
  host.ws.send(JSON.stringify({type:'state:patch',baseVersion:1,operationId:'proxy-tempo',
    label:'Tempo',delta:{bpm:127}}));
  const ack = await host.take('state:ack');
  const update = await guest.take('state:updated');
  assert.equal(ack.version,2);
  assert.equal(update.version,2);
  assert.deepEqual(update.delta,{bpm:127});
  console.log('PASS Caddy HTTPS trusted name, landing pages and health, cross-origin rejection, authenticated WSS host and guest, live edit across the proxy.');
} catch (error) {
  // Caddy access logs are intentionally not enabled; no raw WS frames or room
  // credentials are logged. Assertions avoid embedding invites in output.
  console.error(error);
  for (const {stdout} of children) console.error(stdout.join('').slice(-3500));
  process.exitCode = 1;
} finally {
  for (const ws of sockets) ws.terminate();
  for (const {process} of children) process.kill();
  await Promise.all(children.map(async ({process,stopped}) => {
    const guard = setTimeout(() => process.kill('SIGKILL'),2000);
    await stopped;
    clearTimeout(guard);
  }));
  await rm(dir,{force:true,recursive:true});
}
