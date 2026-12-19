import test from 'node:test';
import assert from 'node:assert/strict';
import { StudioDiscordJoin } from './studioDiscordJoin';

const ticket = 'dj1.' + 'A'.repeat(32);
const good = 'https://studio.example.invalid:8443';
const noop = async () => { throw Error('redeemed unexpectedly'); };

test('receiving does not connect; confirmation fixes the endpoint without exposing a reusable code', async () => {
  const join = new StudioDiscordJoin(good);
  let called = 0;
  assert.equal(join.receive(ticket, false), false);
  assert.equal(join.receive(ticket, true), true);
  assert.equal(join.receive(ticket, true), false);
  assert.equal(called, 0);
  assert.equal(await join.confirm(() => true, async request => {
    called++;
    assert.equal(request.socketUrl, 'wss://studio.example.invalid:8443/ws/collab');
    assert.equal(request.ticket, ticket);
    assert.equal(request.canAdopt(), true);
    assert.equal('roomCode' in request, false);
  }), true);
  assert.equal(called, 1);
  assert.equal(await join.confirm(() => true, noop), false);
});

test('wrong transport or non-opaque values cannot queue Discord join', () => {
  for (const origin of ['http://studio.example.invalid', 'http://localhost', 'https://x.invalid/path', null]) {
    assert.equal(new StudioDiscordJoin(origin).receive(ticket, true), false);
  }
  for (const value of [ticket + '\n', ticket + '=', 'https://other.invalid/#' + ticket,
    ticket.replace('dj1.', 'dj0.'), 'MONO-00112233445566778899AABB', { ticket }]) {
    assert.equal(new StudioDiscordJoin(good).receive(value, true), false);
  }
});

test('expiry, project guard, disconnect and opt-out invalidate pending or in-progress adoption', async () => {
  let now = 5;
  let called = 0;
  const join = new StudioDiscordJoin(good, () => now);
  const redeem = async () => { called++; };
  assert.equal(join.receive(ticket, true), true);
  now += 90_000;
  assert.equal(await join.confirm(() => true, redeem), false);
  assert.equal(join.receive(ticket, true), true);
  assert.equal(await join.confirm(() => false, redeem), false);
  assert.equal(join.receive(ticket, true), true);
  join.cancel();
  assert.equal(await join.confirm(() => true, redeem), false);
  assert.equal(called, 0);
  assert.equal(join.receive(ticket, true), true);
  let projectReady = true;
  assert.equal(await join.confirm(() => projectReady, async request => {
    assert.equal(request.canAdopt(), true);
    projectReady = false;
    assert.equal(request.canAdopt(), false);
    projectReady = true;
    join.cancel();
    assert.equal(request.canAdopt(), false);
    assert.equal(join.receive(ticket, true), false);
  }), false);
});
