import assert from 'node:assert/strict';
import test from 'node:test';
import { RealtimeCollabClient } from './collabClient';
import type { DawHistorySnapshot } from '../utils/commandHistory';

const blank: DawHistorySnapshot = {
  projectTitle: 'Studio', bpm: 120, timeSigNum: 4, timeSigDen: 4, keyRoot: 'C', keyScale: 'Major',
  totalBars: 16, loopEnabled: false, loopStartBeat: 0, loopEndBeat: 16, notebook: {sections: [], mixes: []},
  tracks: [], regions: [], sourceBeats: [], referenceTrack: { loaded: false, activeB: false, name: '', filePath: '',
    integratedLufs: 0, mixIntegratedLufs: 0, autoLoudnessMatch: false, gainOffsetDb: 0 },
};
const origin = new URL('https://studio.example.invalid');
const ticket = 'dj1.' + 'A'.repeat(32);
const socketUrl = 'wss://studio.example.invalid/ws/collab';
const init = { type: 'room:init-discord', roomId: 'studio_' + 'a'.repeat(24), peerId: 'Guest1',
  version: 1, peers: [{id:'Guest1', isHost:false}], snapshot: blank };

class FixtureSocket {
  static OPEN = 1;
  static last: FixtureSocket | undefined;
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: ((event: {code:number}) => void) | null = null;
  onmessage: ((event: {data:string}) => void) | null = null;
  frames: unknown[] = [];
  constructor(readonly url: string) { FixtureSocket.last = this; }
  send(data: string) { this.frames.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  deliver(body: unknown) { this.onmessage?.({data:JSON.stringify(body)}); }
}

test('scoped Discord join uses exactly one WSS frame, suppresses sharing and leaves edits in a separate draft on disconnect', async t => {
  const original = globalThis.WebSocket;
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: FixtureSocket });
  t.after(() => Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: original }));
  FixtureSocket.last = undefined;
  const collab = new RealtimeCollabClient(origin);
  let adopted = 0;
  collab.bind({
    getLocalSnapshot: () => blank, onStatusChange() {}, onPeersChange() {}, onCursorMoved() {},
    onRemoteStateUpdated() {},
    onRoomInit(payload, first) {
      assert.equal(first, true);
      assert.equal(payload.inviteUrl, null);
      assert.equal(payload.roomCode, null);
      assert.equal(payload.peerId, 'Guest1');
      adopted++;
    },
  });
  await assert.rejects(collab.joinDiscordSession({ ticket, socketUrl: 'wss://wrong.invalid/ws/collab', canAdopt: () => true }, 'Mixer'));
  assert.equal(FixtureSocket.last, undefined);
  const joining = collab.joinDiscordSession({ ticket, socketUrl, canAdopt: () => true }, 'Mixer');
  const ws = FixtureSocket.last!;
  assert.equal(String(ws.url), socketUrl);
  assert.equal(adopted, 0);
  ws.onopen?.();
  assert.deepEqual(ws.frames, [{ type: 'room:join-discord', ticket, displayName: 'Mixer' }]);
  ws.deliver(init);
  await joining;
  assert.equal(adopted, 1);
  assert.equal(collab.getRoomCode(), null);
  ws.onclose?.({code:1006});
  assert.equal(collab.isConnected(), false);
  assert.equal(FixtureSocket.last, ws);
});

test('unsafe init and draft change never adopt a Discord room', async t => {
  const original = globalThis.WebSocket;
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: FixtureSocket });
  t.after(() => Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: original }));
  FixtureSocket.last = undefined;
  for (const [frame, guardAfter] of [
    [{ ...init, roomCode: 'unexpected reusable code' }, true],
    [{ ...init, peers: [{ id: 'Guest1', isHost: true }] }, true],
    [init, false],
  ] as const) {
    const collab = new RealtimeCollabClient(origin);
    let live = true;
    collab.bind({
      getLocalSnapshot: () => blank, onStatusChange() {}, onPeersChange() {}, onCursorMoved() {},
      onRemoteStateUpdated() {},
      onRoomInit() { assert.fail('Unexpected project adoption'); },
    });
    const joining = collab.joinDiscordSession({ticket, socketUrl, canAdopt: () => live}, 'Mixer');
    const ws = FixtureSocket.last!;
    ws.onopen?.();
    live = guardAfter;
    ws.deliver(frame);
    await assert.rejects(joining);
    assert.equal(collab.isConnected(), false);
  }
});

test('only the active regular host requests short-lived scoped tickets; revoke discards a late response', async t => {
  const original = globalThis.WebSocket;
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: FixtureSocket });
  t.after(() => Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: original }));
  FixtureSocket.last = undefined;
  const code = 'MONO-00112233445566778899AABB';
  const collab = new RealtimeCollabClient(origin);
  const joining = collab.joinSession(code, 'Host');
  const ws = FixtureSocket.last!;
  ws.onopen?.();
  ws.deliver({ type: 'room:init', roomCode: code, peerId: 'Host1', version: 1,
    peers: [{id:'Host1',isHost:true}], snapshot: blank });
  await joining;
  t.after(() => collab.leaveSession());
  const waiting = collab.requestDiscordGuestTicket();
  const req = ws.frames.at(-1) as {type:string;requestId:string};
  assert.equal(req.type, 'room:discord-ticket');
  assert.equal(await collab.requestDiscordGuestTicket(), null);
  const issuedAt = Date.now();
  ws.deliver({type:'room:discord-ticket', requestId:'unrelated', ticket, issuedAt, expiresAt:issuedAt+90_000});
  ws.deliver({type:'room:discord-ticket', requestId:req.requestId, ticket, issuedAt, expiresAt:issuedAt+90_000});
  assert.deepEqual(await waiting, {ticket, issuedAt, expiresAt:issuedAt+90_000});
  const revoked = collab.requestDiscordGuestTicket();
  collab.revokeDiscordGuestTickets();
  assert.equal(await revoked, null);
  assert.deepEqual(ws.frames.at(-1), {type:'room:discord-ticket-revoke'});
});
