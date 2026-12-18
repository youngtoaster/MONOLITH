const assert = require('node:assert/strict');
const fs = require('node:fs');
const { stripTypeScriptTypes } = require('node:module');
const code = process.argv[2] ? fs.readFileSync(process.argv[2], 'utf8') : fs.readFileSync('src/utils/collabAssetChannel.ts', 'utf8');
const api = new Function(stripTypeScriptTypes(code).replace(/^export /gm, '') +
  '\nreturn { CollabAssetChannel, ASSET_FRAME_BYTES };')();
const { CollabAssetChannel, ASSET_FRAME_BYTES } = api;
const offer = { offerId: '1'.repeat(32), sha256: 'a'.repeat(64), byteLength: 195_000 };
const data = Uint8Array.from({ length: offer.byteLength }, (_, i) => i & 255);
const later = () => new Promise(resolve => setImmediate(resolve));
const eventual = async p => {
  for (let i = 0; i < 100; i++) { if (p()) return; await later(); }
  assert.fail('Condition did not arrive');
};

class Endpoint extends EventTarget {
  readyState = 'open';
  ordered = true;
  maxRetransmits = null;
  maxPacketLifeTime = null;
  bufferedAmount = 0;
  sent = [];
  mutate;
  send(raw) {
    assert.equal(this.readyState, 'open');
    this.sent.push(raw);
    const outgoing = this.mutate ? this.mutate(raw) : raw;
    queueMicrotask(() => this.other.readyState === 'open' &&
      this.other.dispatchEvent(new MessageEvent('message', { data: outgoing })));
  }
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
  }
}
function pair() {
  const x = new Endpoint(), y = new Endpoint();
  x.other = y; y.other = x;
  return [x, y];
}
function setup(extra = {}) {
  const [left, right] = pair();
  const results = { closes: 0, retire: 0, finish: 0, receipts: [], errors: [], writes: [] };
  const send = new CollabAssetChannel(left, { beginReceive: async () => assert.fail(), onReceived: () => assert.fail(),
    maxMessageSize: () => extra.cap, timeoutMs: extra.timeoutMs ?? 4000 });
  const recv = new CollabAssetChannel(right, {
    beginReceive: async (remote, signal) => {
      assert.deepEqual(remote, offer);
      if (extra.authorize) await extra.authorize(signal);
      return {
        write: async (offset, bytes) => {
          if (extra.write) await extra.write(offset);
          results.writes.push({ offset, value: Uint8Array.from(bytes) });
        },
        finish: async () => {
          results.finish++;
          if (extra.failFinish) throw new Error('bad SHA');
          const bytes = new Uint8Array(offer.byteLength);
          for (const { offset, value } of results.writes) bytes.set(value, offset);
          assert.deepEqual(bytes, data);
          return { localReceipt: 'verified' };
        },
        abort: async () => { results.retire++; },
      };
    },
    onReceived: (receipt, remote) => { assert.deepEqual(remote, offer); results.receipts.push(receipt); },
    onReceiveError: error => results.errors.push(error),
    timeoutMs: extra.timeoutMs ?? 4000,
  });
  const source = {
    read: async (offset, length) => data.slice(offset, offset + (extra.shorten ? length - 1 : length)),
    close: async () => { results.closes++; },
  };
  return { left, right, send, recv, source, results, close: () => { send.close(); recv.close(); } };
}
const controls = endpoint => endpoint.sent.filter(x => typeof x === 'string').map(x => JSON.parse(x));
const frames = endpoint => endpoint.sent.filter(x => x instanceof ArrayBuffer);
(async () => {
  let unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  const normal = setup({ write: offset => offset === 0 ? gate : undefined });
  const ok = normal.send.send(offer, normal.source);
  await eventual(() => frames(normal.left).length === 8);
  assert.equal(controls(normal.right).filter(x => x.type === 'ack').length, 0, 'Do not ACK a stalled write');
  await later(); assert.equal(frames(normal.left).length, 8, 'Do not outrun eight writes');
  unblock(); await ok;
  assert.equal(normal.results.receipts.length, 1);
  const wireOffer = controls(normal.left).find(x => x.type === 'offer');
  assert.deepEqual(Object.keys(wireOffer).sort(), ['byteLength', 'id', 'offerId', 'sha256', 'type']);
  assert.equal(wireOffer.offerId, offer.offerId);
  assert.notEqual(wireOffer.id, wireOffer.offerId);
  assert.equal(normal.results.closes, 1);
  assert.equal(normal.results.retire, 0);
  assert.ok(frames(normal.left).every(x => x.byteLength <= ASSET_FRAME_BYTES));
  normal.close();

  const backpressure = setup({ cap: 2048 });
  backpressure.left.bufferedAmount = 260 * 1024;
  const paused = backpressure.send.send(offer, backpressure.source);
  await eventual(() => controls(backpressure.right).some(x => x.type === 'accept'));
  await later(); assert.equal(frames(backpressure.left).length, 0);
  backpressure.left.bufferedAmount = 0;
  backpressure.left.dispatchEvent(new Event('bufferedamountlow'));
  await paused; assert.ok(frames(backpressure.left).every(x => x.byteLength <= 2048));
  backpressure.close();

  const malformed = setup();
  malformed.left.mutate = raw => {
    if (!(raw instanceof ArrayBuffer)) return raw;
    const bad = raw.slice(0); new DataView(bad).setUint32(16, 1); return bad;
  };
  await assert.rejects(malformed.send.send(offer, malformed.source));
  assert.equal(malformed.results.retire, 1);
  assert.equal(malformed.results.finish, 0);
  malformed.close();

  const badhash = setup({ failFinish: true });
  await assert.rejects(badhash.send.send(offer, badhash.source));
  assert.equal(badhash.results.receipts.length, 0);
  assert.equal(badhash.results.retire, 1);
  badhash.close();

  const shortened = setup({ shorten: true });
  await assert.rejects(shortened.send.send(offer, shortened.source), /changed or ended/);
  await eventual(() => shortened.results.retire === 1);
  shortened.close();

  let late;
  const authorization = new Promise(resolve => { late = resolve; });
  const expired = setup({ timeoutMs: 25, authorize: () => authorization });
  await assert.rejects(expired.send.send(offer, expired.source), /timed out|ended/);
  late();
  await eventual(() => expired.results.retire === 1);
  assert.equal(expired.results.finish, 0);
  expired.close();

  for (const change of [
    x => { delete x.offerId; },
    x => { x.offerId = x.id; },
    x => { x.offerId = 'F'.repeat(32); },
    x => { x.path = 'audio/forbidden.wav'; },
  ]) {
    const invalid = setup({ timeoutMs: 25, authorize: () => assert.fail('malformed offer was authorized') });
    invalid.left.mutate = raw => {
      if (typeof raw !== 'string') return raw;
      const msg = JSON.parse(raw);
      if (msg.type === 'offer') change(msg);
      return JSON.stringify(msg);
    };
    await assert.rejects(invalid.send.send(offer, invalid.source), /timed out/);
    assert.deepEqual(invalid.right.sent, []);
    invalid.close();
  }

  const badChannel = new Endpoint();
  badChannel.ordered = false;
  assert.throws(() => new CollabAssetChannel(badChannel, {}), /reliable and ordered/);
  console.log('Audio channel passed ordered delivery, 8-chunk window, write-before-ACK, SCTP max/frame cap, backpressure, wrong offset, failed native verification, short source, late cleanup, reliability check.');
})().catch(error => { console.error(error); process.exitCode = 1; });
