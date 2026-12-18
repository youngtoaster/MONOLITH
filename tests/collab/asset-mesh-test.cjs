const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { stripTypeScriptTypes } = require('node:module');
const source = (readFileSync(process.argv[2] ?? 'src/utils/collabPeerMesh.ts', 'utf8')).replace(/^import [^\r\n]*\r?\n/, '');
const sanitize = x => typeof x?.viewportX === 'number' && typeof x?.viewportY === 'number' ? x : null;
const Mesh = new Function('sanitizeCursorPayload',
  stripTypeScriptTypes(source).replace(/^export /gm,'')+'\nreturn CollabPeerMesh;')(sanitize);

const ids = ['A','B','C','D','E','F'];
const presence = 'monolith-presence-v1', assets = 'monolith-assets-v2';
class Channel extends EventTarget {
  constructor(label, options) {
    super(); this.label = label; this.readyState = 'open';
    this.ordered = options.ordered; this.maxRetransmits = options.maxRetransmits ?? null;
    this.maxPacketLifeTime = options.maxPacketLifeTime ?? null; this.bufferedAmount = 0;
  }
  send(data) { if (this.readyState === 'open') this.other?.onmessage?.({ data }); }
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
  }
}
class PC {
  constructor() { this.localDescription = this.remoteDescription = null; this.signalingState = 'stable';
    this.connectionState = 'new'; this.channels = []; this.candidates = []; this.sctp = { maxMessageSize: 65536 }; }
  createDataChannel(label, options) {
    const channel = new Channel(label, options); this.channels.push(channel); return channel;
  }
  async createOffer() { return { type:'offer', sdp:'mock offer' }; }
  async createAnswer() { return { type:'answer', sdp:'mock answer' }; }
  async setLocalDescription(desc) {
    this.localDescription = desc; this.onicecandidate({ candidate: { toJSON: () => ({ candidate: 'mock ICE' }) } });
  }
  async setRemoteDescription(desc) { this.remoteDescription = desc; }
  async addIceCandidate(c) { assert.ok(this.remoteDescription); this.candidates.push(c); }
  close() { this.signalingState = 'closed'; }
}
async function makeRoster(capable, localDisabled = [], failAsset = []) {
  const nodes = new Map(), sent = [];
  for (const id of ids) {
    const remotes = ids.filter(r => r !== id), pc = new Map(), receipts = [], gone = [], cursors = [];
    let index = 0;
    const mesh = new Mesh({
      peerId:id, iceServers:[], createConnection:() => { const p = new PC(); pc.set(remotes[index++], p); return p; },
      sendSignal:(to, signal) => { sent.push(signal); nodes.get(to).mesh.receiveSignal(id, signal); },
      onCursor:(from, msg) => cursors.push([from,msg.sequence]),
      ...(localDisabled.includes(id) ? {} : { onAssetChannel:hooks => {
        if (failAsset.includes(id)) throw new Error('local asset handler');
        receipts.push(hooks);
        return () => gone.push(hooks.peerId);
      } }),
    });
    nodes.set(id, { mesh, pc, receipts, gone, cursors });
  }
  for (const v of nodes.values()) v.mesh.updatePeers(ids, capable);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.filter(x => x.description).length, 30);
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
    const a = nodes.get(ids[i]).pc.get(ids[j]), b = nodes.get(ids[j]).pc.get(ids[i]);
    assert.equal(a.localDescription.type, 'offer'); assert.equal(b.localDescription.type, 'answer');
    assert.equal(a.candidates.length, 1); assert.equal(b.candidates.length, 1);
    assert.equal(a.channels.filter(c => c.label === presence).length, 1);
    for (const c of a.channels.filter(c => c.readyState === 'open')) {
      const other = new Channel(c.label, c); c.other = other; other.other = c;
      b.ondatachannel({ channel: other });
    }
    a.connectionState = b.connectionState = 'connected';
  }
  return nodes;
}
(async () => {
  const pointer = { viewportX:.3, viewportY:.4, viewArea:'timeline' };
  const all = await makeRoster(ids);
  const a = all.get('A'), b = all.get('B');
  for (const [id, node] of all) {
    assert.deepEqual(node.receipts.map(h => h.peerId).sort(), ids.filter(p => p !== id));
    assert.ok(node.receipts.every(h => h.channel.label === assets && h.channel.ordered &&
      h.channel.maxRetransmits === null && h.maxMessageSize() === 65536));
    assert.deepEqual(node.mesh.sendCursor(pointer, null, 1), ids.filter(p => p !== id));
  }
  assert.equal(a.cursors.length, 5);
  a.mesh.updatePeers(ids.slice(0, 5), ids);
  assert.deepEqual(a.gone,['F']); assert.equal(a.pc.get('F').signalingState,'closed');
  assert.equal(a.receipts.find(h => h.peerId === 'F').channel.readyState,'closed');
  const lane = b.receipts.find(h => h.peerId === 'A').channel;
  lane.dispatchEvent(new Event('error'));
  assert.deepEqual(b.gone,['A']); assert.equal(lane.readyState,'closed');
  const repeat = new Channel(assets, { ordered:true });
  b.pc.get('A').ondatachannel({channel:repeat});
  assert.equal(repeat.readyState,'closed');
  assert.deepEqual(b.mesh.sendCursor(pointer, null, 2), ids.filter(p => p !== 'B'));
  a.mesh.updatePeers(ids.slice(0, 5), ['A','C','D','E']);
  assert.deepEqual(a.gone,['F','B']); assert.equal(a.pc.get('B').signalingState,'stable');
  a.mesh.close(); assert.equal(new Set(a.gone).size, 5);
  b.mesh.close(); assert.equal(b.gone.filter(p => p === 'A').length,1);

  const mixed = await makeRoster(['A','B','C'], ['C'], ['B']);
  const mA = mixed.get('A'), mC = mixed.get('C'), mD = mixed.get('D');
  assert.equal(mC.receipts.length,0); assert.equal(mD.receipts.length,0);
  assert.equal(mA.pc.get('D').channels.filter(c => c.label === assets).length,0);
  assert.equal(mA.pc.get('B').channels.find(c => c.label === assets).readyState,'open');
  assert.equal(mixed.get('B').receipts.length,0); // Rejection is local lane, not pair.
  assert.deepEqual(mA.mesh.sendCursor(pointer, null, 3),ids.slice(1));
  const unnegotiated = new Channel(assets,{ordered:true});
  mD.pc.get('A').ondatachannel({channel:unnegotiated});
  assert.equal(unnegotiated.readyState,'closed');

  const denied = await makeRoster([]);
  for (const node of denied.values()) {
    assert.equal(node.receipts.length,0);
    assert.ok(Array.from(node.pc.values()).every(p => p.channels.every(c => c.label !== assets)));
    node.mesh.close();
  }
  console.log('Mesh passed 15 RTC pairs, 30 asset endpoints, real memberships in simulated roster, disabled and invalid labels, one-shot lane/revocation/leave cleanup, and isolated presence.');
})().catch(error => { console.error(error); process.exitCode = 1; });
