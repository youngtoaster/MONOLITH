import test from 'node:test';
import assert from 'node:assert/strict';
import { createLanHostAdapter } from './lanHostAdapter';
import { LAN_COMMAND_KINDS, LAN_EDIT_KINDS, LanSessionAuthority, type LanSessionSource } from '../utils/lanSessionProtocol';

const selectionId = 'I'.repeat(43), runId = 'R'.repeat(43), leaseId = 'L'.repeat(43), peerId = 'P'.repeat(43);
const code = `ML1|192.168.1.45:51234|${'X'.repeat(43)}|${'Y'.repeat(43)}`;
const next = () => new Promise<void>(resolve => setImmediate(resolve));
const makeBatch = (phase: string, nextSeq: number, events: unknown[] = [], extras = {}) => ({
  runId, phase, events, nextSeq, terminal: null, mustReset: false,
  leaseId: phase === 'paired' ? leaseId : null, ...extras,
});
const request = { seq: 2, type: 'pair-request', peerId, deviceName: 'Galaxy Fold' };
const paired = { seq: 3, type: 'paired' };
const payload = (seq: number, commandId: string, revision: number, command: unknown, sessionId = 'fixture-session') => ({
  seq, type: 'payload', payload: { type: 'command', version: 1, sessionId, revision, commandId, command },
});
function fixture() {
  let cap = true, generation = 1, bpm = 120, time = 100, created = 0, applied = 0;
  const calls: Array<[string, Record<string, unknown> | undefined]> = [];
  const timers = new Set<() => void>();
  const batches: unknown[] = [];
  const listeners = new Set<() => void>();
  let start: Promise<unknown> | undefined;
  let application: (() => Promise<boolean>) | undefined;
  const source = (capabilities = LAN_COMMAND_KINDS): LanSessionSource => ({
    generation, title: 'C:\\private\\demo.monolith', bpm, timeSigNum: 4, timeSigDen: 4, totalBars: 8,
    playing: false, selectedTrackId: 'private-track', writable: true,
    tracks: [{ id: 'private-track', name: 'C:\\private\\song.wav', kind: 'audio',
      color: '#112233', mute: false, solo: false, faderDb: 0 }],
    regions: [], capabilities,
  });
  const bridge = createLanHostAdapter({
    generation: () => generation,
    watchGeneration(callback) { listeners.add(callback); return () => { listeners.delete(callback); }; },
    createAuthority(kinds) {
      created += 1;
      return new LanSessionAuthority({
        read: () => ({ ...source(), capabilities: LAN_COMMAND_KINDS.filter(k => kinds.has(k)) }),
        apply: (_generation, command) => {
          applied += 1;
          if (application) return application();
          if (command.kind === 'set-tempo') bpm = command.bpm;
          return true;
        },
      }, 'fixture-session');
    },
    now: () => time,
    schedule(callback) { timers.add(callback); return () => { timers.delete(callback); }; },
    async invoke(command, args) {
      const name = command.split('|').at(-1)!;
      calls.push([name, args]);
      if (command === 'get_lan_native_capability') return cap;
      assert.ok(command.startsWith('plugin:studio-link|'));
      if (name === 'lan_list_private_interfaces') return [{ selectionId, label: 'Wi-Fi', address: '192.168.1.45', prefix: 24 }];
      if (name === 'lan_start_host') return start ?? { runId, pairingCode: code, expiresInSeconds: 90 };
      if (name === 'lan_poll') return batches.shift();
      return null;
    },
  });
  const display = () => bridge.getState().phase;
  const sent = () => calls.filter(call => call[0] === 'lan_send').map(call => call[1]!);
  const open = async () => { bridge.open?.(); await next(); };
  const offer = async () => {
    await open();
    assert.equal(await bridge.pairingAction({ kind: 'start', interfaceId: selectionId }), 'ok');
  };
  async function tick(result: unknown) {
    batches.push(result);
    const [scheduled] = timers;
    assert.ok(scheduled, 'a poll was scheduled');
    timers.delete(scheduled);
    scheduled();
    await next();
  }
  const ask = async () => tick(makeBatch('awaiting-approval', 2, [{ seq: 1, type: 'host-ready' }, request]));
  const approve = async () => bridge.pairingAction({ kind: 'decide', requestId: peerId, approved: true });
  const connect = async () => {
    await offer(); await ask(); assert.equal(await approve(), 'ok');
    await tick(makeBatch('paired', 3, [paired]));
  };
  return { bridge, calls, open, offer, display, tick, ask, approve, connect, sent, timers,
    setCap(value: boolean) { cap = value; },
    setTime(value: number) { time = value; },
    changeProject() { generation += 1; for (const call of listeners) call(); },
    setStart(value: Promise<unknown>) { start = value; },
    setApply(value: () => Promise<boolean>) { application = value; },
    created: () => created, applied: () => applied,
  };
}
test('Windows app gate denies all studio IPC and an unsolicited start', async () => {
  const f = fixture(); f.setCap(false);
  assert.equal(await f.bridge.pairingAction({ kind: 'start', interfaceId: selectionId }), 'failed');
  await f.open();
  assert.equal(f.display(), 'unavailable');
  assert.deepEqual(f.calls.map(([name]) => name), ['get_lan_native_capability']);
  assert.equal(f.timers.size, 0);
});
test('selected interface and displayed approval are exact, and native paired creates one authority only', async () => {
  const f = fixture(); await f.open();
  assert.equal(await f.bridge.pairingAction({ kind: 'start', interfaceId: runId }), 'failed');
  assert.equal(await f.bridge.pairingAction({ kind: 'start', interfaceId: selectionId }), 'ok');
  assert.deepEqual(f.calls.at(-1), ['lan_start_host', { selectionId }]);
  assert.equal(f.bridge.getState().phase, 'offering');
  await f.ask();
  assert.equal(f.display(), 'approval');
  assert.equal(await f.bridge.pairingAction({ kind: 'decide', requestId: runId, approved: true }), 'failed');
  assert.equal(await f.approve(), 'ok');
  assert.deepEqual(f.calls.at(-1), ['lan_approve_peer', { runId, peerId }]);
  assert.equal(f.created(), 0);
  assert.deepEqual(f.sent(), []);
  await f.tick(makeBatch('paired', 3, [paired]));
  assert.equal(f.created(), 1);
  assert.equal(f.display(), 'connected');
  await f.tick(makeBatch('paired', 3));
  assert.equal(f.sent().length, 1);
  assert.equal(f.sent()[0].leaseId, leaseId);
  const json = JSON.stringify(f.sent());
  assert.doesNotMatch(json, /private|song.wav|fixture-path|ML1/);
  assert.deepEqual(JSON.parse(json)[0].payload.session.capabilities, LAN_EDIT_KINDS);
});
test('publishes a bounded revision and exactly one command, refusing queued, replayed and stale commands', async () => {
  const f = fixture(); await f.connect();
  const cmd = (seq: number, id: string, rev: number) => payload(seq, id, rev, { kind: 'set-tempo', bpm: 132 });
  await f.tick(makeBatch('paired', 5, [cmd(4, 'accepted', 1), cmd(5, 'queued', 2)]));
  await f.tick(makeBatch('paired', 6, [cmd(6, 'queued', 2)]));
  await f.tick(makeBatch('paired', 7, [cmd(7, 'stale', 1)]));
  assert.equal(f.applied(), 1);
  const msgs = f.sent().map(x => x.payload) as Array<{ type: string; revision: number; status?: string }>;
  assert.deepEqual(msgs.map(m => [m.type, m.revision, m.status]), [
    ['session', 1, undefined], ['session', 2, undefined], ['result', 2, 'applied'],
    ['result', 2, 'rejected'], ['result', 2, 'rejected'], ['result', 2, 'stale'],
  ]);
});
test('decline goes straight to stop; a pending payload or unapproved lease never constructs an authority', async () => {
  const f = fixture(); await f.offer(); await f.ask();
  assert.equal(await f.bridge.pairingAction({ kind: 'decide', requestId: peerId, approved: false }), 'declined');
  assert.deepEqual(f.calls.at(-1), ['lan_stop', { runId }]); assert.equal(f.created(), 0);
  for (const incoming of [
    makeBatch('paired', 3, [paired]),
    makeBatch('awaiting-approval', 3, [payload(3, 'pending', 1, { kind: 'set-tempo', bpm: 132 })]),
  ]) {
    const g = fixture(); await g.offer(); await g.ask();
    await g.tick(incoming);
    assert.equal(g.created(), 0); assert.equal(g.display(), 'error'); assert.equal(g.sent().length, 0);
  }
});
test('wrong native run/lease, stale cursor, mixed-session and unsupported payloads fail closed before any apply', async () => {
  for (const incoming of [
    makeBatch('paired', 3, [], { runId: 'W'.repeat(43) }),
    makeBatch('paired', 3, [], { leaseId: 'W'.repeat(43) }),
    makeBatch('paired', 2),
    makeBatch('paired', 5, [payload(4, 'apparently-valid', 1, { kind: 'set-tempo', bpm: 132 }),
      payload(5, 'different-session', 2, { kind: 'set-tempo', bpm: 160 }, 'wrong-session')]),
    makeBatch('paired', 4, [payload(4, 'native-not-approved', 1, { kind: 'stop' })]),
  ]) {
    const f = fixture(); await f.connect();
    await f.tick(incoming);
    assert.equal(f.display(), 'error'); assert.equal(f.applied(), 0);
    assert.deepEqual(f.calls.at(-1), ['lan_stop', { runId }]);
  }
});
test('project replacement suppresses late replies, cancels the old lease, and does not create a new one', async () => {
  const f = fixture(); await f.connect();
  let finish: ((value: boolean) => void) | undefined;
  f.setApply(() => new Promise(resolve => { finish = resolve; }));
  await f.tick(makeBatch('paired', 4, [payload(4, 'late', 1, { kind: 'set-tempo', bpm: 132 })]));
  assert.equal(f.applied(), 1);
  f.changeProject();
  finish?.(true);
  await next();
  assert.equal(f.display(), 'error');
  assert.equal(f.sent().length, 1);
  assert.equal(f.timers.size, 0);
  assert.equal(f.created(), 1);
  assert.deepEqual(f.calls.at(-1), ['lan_stop', { runId }]);
});
test('closing during native start stops the returned run once; expiry and terminal failure never reconnect', async () => {
  const f = fixture(); await f.open();
  let ready: ((run: unknown) => void) | undefined;
  f.setStart(new Promise(resolve => { ready = resolve; }));
  const starting = f.bridge.pairingAction({ kind: 'start', interfaceId: selectionId });
  f.bridge.close?.();
  ready?.({ runId, pairingCode: code, expiresInSeconds: 90 });
  assert.equal(await starting, 'failed');
  assert.deepEqual(f.calls.at(-1), ['lan_stop', { runId }]);
  assert.equal(f.timers.size, 0);
  const g = fixture(); await g.offer(); g.setTime(90_101);
  await g.tick(makeBatch('waiting-for-guest', 0));
  assert.deepEqual(g.bridge.getState(), { phase: 'error', role: 'host', issue: 'expired' });
  const h = fixture(); await h.connect();
  await h.tick(makeBatch('stopped', 4, [], { terminal: 'link-closed', mustReset: true }));
  assert.deepEqual(h.bridge.getState(), { phase: 'error', role: 'host', issue: 'network-loss' });
  assert.equal(h.timers.size, 0);
});

test('a native offer for any other interface or an invalid port is revoked before disclosure', async () => {
  for (const address of ['192.168.1.46:51234', '192.168.1.45:0', '192.168.1.45:65536']) {
    const f = fixture(); await f.open();
    f.setStart(Promise.resolve({ runId, pairingCode: code.replace('192.168.1.45:51234', address), expiresInSeconds: 90 }));
    assert.equal(await f.bridge.pairingAction({ kind: 'start', interfaceId: selectionId }), 'failed');
    assert.deepEqual(f.bridge.getState(), { role: 'host', phase: 'error', issue: 'failed' });
    assert.deepEqual(f.calls.at(-1), ['lan_stop', { runId }]);
  }
});
