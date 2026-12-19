import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

const root = process.argv[2];
if (process.argv.length !== 3 || !path.isAbsolute(root)) throw new Error('Pass the absolute unpacked Studio Host directory.');
const contents = await readdir(root);
assert.deepEqual(contents.sort(), [
  'START HERE.md', 'Start MONOLITH Studio.cmd', 'THIRD-PARTY-NOTICES.txt',
  'CHANGELOG.md', 'build.json', 'dist', 'scripts', 'server.mjs',
].sort(), 'Package ships no runtime download, vendor SDK, source dependencies or extra per-user files.');
const build = JSON.parse(await readFile(path.join(root, 'build.json'), 'utf8'));
assert.equal(build.channel, 'studio-host-pilot');
assert.equal(build.nodeMajor, 24);
assert.equal(build.serverSha256, createHash('sha256').update(await readFile(path.join(root, 'server.mjs'))).digest('hex'));
assert((await stat(path.join(root, 'dist', 'studio-browser-pilot.txt'))).isFile(), 'Missing browser-pilot build marker.');

const selector = net.createServer();
await new Promise((resolve, reject) => {
  selector.once('error', reject);
  selector.listen(0, '127.0.0.1', resolve);
});
const port = selector.address().port;
await new Promise((resolve, reject) => selector.close(err => err ? reject(err) : resolve()));
const base = `http://127.0.0.1:${port}`;
const windows = process.platform === 'win32';
const entry = windows ? (process.env.ComSpec || 'cmd.exe') : process.execPath;
const args = windows
  ? ['/d', '/s', '/c', `""${path.join(root, 'Start MONOLITH Studio.cmd')}" --port ${port}"`]
  : [path.join(root, 'scripts', 'start-studio-host.mjs'), '--port', String(port)];
const child = spawn(entry, args, {
  cwd: root, windowsHide: true, windowsVerbatimArguments: windows, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
});
const peers = [];
let stdout = '';
let stderr = '';
child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-4096); });
child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-1024); });

async function until(probe, label, max = 15_000) {
  const end = Date.now() + max;
  while (Date.now() < end) {
    const hit = probe();
    if (hit) return hit;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error(label);
}

function openPeer(code, displayName) {
  const ws = new WebSocket(`${base.replace('http:', 'ws:')}/ws/collab`);
  peers.push(ws);
  const events = [];
  ws.addEventListener('message', event => events.push(JSON.parse(event.data)));
  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'room:join', roomCode: code, displayName }));
  }, { once: true });
  return {
    send(message) { ws.send(JSON.stringify(message)); },
    take(type) { return until(() => {
      const index = events.findIndex(message => message.type === type);
      return index >= 0 ? events.splice(index, 1)[0] : null;
    }, 'Missing packaged Studio protocol message: ' + type, 3_500); },
  };
}

try {
  child.once('error', () => { stderr = 'Could not launch the extracted application.'; });
  const controls = await until(() => {
    if (child.exitCode !== null) throw new Error('Packaged Studio exited before its control page was ready.');
    return stdout.match(/Host controls: (http:\/\/127\.0\.0\.1:\d+\/)/)?.[1];
  }, 'Packaged Studio did not expose its private localhost control page.', 25_000);
  assert(stdout.includes('Studio: ' + base + '/'), 'Launcher did not bind the expected localhost endpoint.');
  assert.notEqual(new URL(controls).port, String(port), 'Studio and controls must listen on different ports.');
  const html = await (await fetch(base)).text();
  assert(/<script[^>]+src="\/assets\//.test(html), 'A production Studio page should be served from the ZIP.');
  const assetPath = html.match(/<script[^>]+src="(\/assets\/[^"]+)"/)?.[1];
  assert(assetPath && (await fetch(new URL(assetPath, base))).ok, 'A production Studio JavaScript bundle must load.');
  const invite = await fetch(base + '/studio-join.html');
  assert.equal(invite.status, 200, 'Invite landing page is available.');
  const keyResponse = await fetch(controls);
  assert.equal(keyResponse.status, 200);
  assert.equal(keyResponse.headers.get('cache-control'), 'no-store');
  const key = (await keyResponse.text()).match(/id="key" readonly value="([A-Za-z0-9_-]{43})"/)?.[1];
  if (!key || stdout.includes(key) || stderr.includes(key)) throw new Error('The host key must be absent from command output and present only on the control page.');
  assert(!(await (await fetch(base)).text()).includes(key), 'The public Studio page must not expose the host key.');
  const foreignControls = await fetch(controls, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(foreignControls.status, 403, 'Control page must reject a cross-site browser request.');

  const snapshot = {
    projectTitle: 'Portable Smoke Test', bpm: 110, timeSigNum: 4, timeSigDen: 4, keyRoot: 'C',
    keyScale: 'Major', totalBars: 16, loopEnabled: false, loopStartBeat: 0, loopEndBeat: 16,
    notebook: { sections: [], mixes: [] }, tracks: [], regions: [], sourceBeats: [],
    referenceTrack: { loaded: false, activeB: false, name: '', filePath: '', integratedLufs: 0,
      mixIntegratedLufs: 0, autoLoudnessMatch: false, gainOffsetDb: 0 },
  };
  const request = (hostKey, origin = base) => fetch(base + '/api/collab/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify(hostKey ? { snapshot, hostKey } : { snapshot }),
  });
  assert.equal((await request()).status, 403, 'A guest cannot create a room without the local host key.');
  assert.equal((await request(key, 'https://foreign.invalid')).status, 403, 'A wrong origin cannot use the host key.');
  const created = await request(key);
  assert.equal(created.status, 201, 'Valid protected room creation failed.');
  const roomCode = (await created.json()).roomCode;
  if (typeof roomCode !== 'string' || !/^MONO-[A-F0-9]{24}$/.test(roomCode)) throw new Error('Invalid room format.');
  const host = openPeer(roomCode, 'Host fixture');
  await host.take('room:init');
  const guest = openPeer(roomCode, 'Guest fixture');
  const second = await guest.take('room:init');
  assert.equal(second.peers.length, 2);
  host.send({ type: 'state:patch', baseVersion: 1, operationId: 'package-op-1', label: 'Tempo', delta: { bpm: 128 } });
  assert.deepEqual((await guest.take('state:updated')).delta, { bpm: 128 });
  host.send({ type: 'cursor:move', cursor: { viewportX: 0.32, viewportY: 0.67, viewArea: 'timeline',
    timelineBeat: 4, trackId: 'track-1', trackRelY: 0.34 }, sequence: 1 });
  assert.equal((await guest.take('cursor:moved')).name, 'Host fixture');
  console.log('PASS unpacked Studio Host: protected local control, production assets, invite route, live tempo and named cursor.');
} finally {
  for (const peer of peers) peer.close();
  if (child.pid && child.exitCode === null) {
    if (windows) spawnSync('taskkill.exe', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true });
    else child.kill('SIGTERM');
  }
}
