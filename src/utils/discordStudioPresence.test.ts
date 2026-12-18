import test from 'node:test';
import assert from 'node:assert/strict';
import { DiscordStudioPresenceController, discordStudioOccupancy, discordStudioPayload, type DiscordStudioPresence } from './discordStudioPresence';

const roster = [
  { id: 'host-private', isHost: true, name: 'Do not share name' },
  { id: 'guest-private', isHost: false },
];
const hosting = {
  collabStatus: 'connected',
  collabError: null,
  collabSelfPeerId: roster[0].id,
  collabPeers: roster,
  collabRoomCode: 'Private invite should never reach Discord',
  projectName: 'Private project should never reach Discord',
};

test('only consented connected hosts publish occupancy; no identities or metadata escape', () => {
  assert.equal(discordStudioOccupancy(false, hosting), null);
  assert.equal(discordStudioOccupancy(true, hosting), 2);
  assert.equal(discordStudioOccupancy(true, { ...hosting, collabSelfPeerId: roster[1].id }), null);
  assert.equal(discordStudioOccupancy(true, { ...hosting, collabSelfPeerId: null }), null);
  assert.equal(discordStudioOccupancy(true, { ...hosting, collabStatus: 'reconnecting' }), null);
  assert.equal(discordStudioOccupancy(true, { ...hosting, collabStatus: 'disconnected' }), null);
  assert.equal(discordStudioOccupancy(true, { ...hosting, collabError: 'Failed only locally' }), null);
  assert.equal(discordStudioOccupancy(true, { ...hosting, collabPeers: [] }), null);
  assert.equal(discordStudioOccupancy(true, { ...hosting, collabPeers: [roster[0], roster[0]] }), null);
  assert.equal(discordStudioOccupancy(true, { ...hosting, collabPeers: [roster[0], { id: 'other-host', isHost: true }] }), null);
  const occupied = Array.from({ length: 6 }, (_, index) => ({ id: String(index), isHost: index === 0 }));
  assert.equal(discordStudioOccupancy(true, { ...hosting, collabSelfPeerId: '0', collabPeers: occupied }), 6);
  assert.equal(discordStudioOccupancy(true, { ...hosting, collabSelfPeerId: '0', collabPeers: [...occupied, { id: '6' }] }), null);
});

test('IPC uses a numeric sentinel for clear and never sends names or invites', () => {
  assert.deepEqual(discordStudioPayload(6), { active: true, occupancy: 6 });
  assert.deepEqual(discordStudioPayload(null), { active: false, occupancy: 0 });
});

test('no writes before consent; no duplicates; clears on leave or opt-out', async () => {
  const writes: DiscordStudioPresence[] = [];
  const lifecycle = new DiscordStudioPresenceController(async value => { writes.push(value); }, assert.fail);
  await lifecycle.update(null);
  assert.deepEqual(writes, []);
  await lifecycle.update(2);
  await lifecycle.update(2);
  await lifecycle.update(3);
  await lifecycle.update(null);
  await lifecycle.update(null);
  assert.deepEqual(writes, [2, 3, null]);
});

test('same-turn opt-out cancels first publish before native IPC', async () => {
  const writes: DiscordStudioPresence[] = [];
  const lifecycle = new DiscordStudioPresenceController(async value => { writes.push(value); }, assert.fail);
  const pending = lifecycle.update(2);
  await lifecycle.update(null);
  await pending;
  assert.deepEqual(writes, []);
});

test('clear waits for pending publish and intermediate occupancy cannot overtake it', async () => {
  const writes: DiscordStudioPresence[] = [];
  let unblock!: () => void;
  const held = new Promise<void>(resolve => { unblock = resolve; });
  const lifecycle = new DiscordStudioPresenceController(async value => {
    writes.push(value);
    if (value === 1) await held;
  }, assert.fail);
  const first = lifecycle.update(1);
  await Promise.resolve();
  assert.deepEqual(writes, [1]);
  void lifecycle.update(3);
  const final = lifecycle.update(null);
  unblock();
  await Promise.all([first, final]);
  assert.deepEqual(writes, [1, null]);
});

test('failed publish is cleared without retrying stale occupancy', async () => {
  const writes: DiscordStudioPresence[] = [];
  let failures = 0;
  let reject!: () => void;
  const held = new Promise<void>((_, fail) => { reject = () => fail(new Error('native failure')); });
  const lifecycle = new DiscordStudioPresenceController(async value => {
    writes.push(value);
    if (value === 1) await held;
  }, () => { failures += 1; });
  const first = lifecycle.update(1);
  await Promise.resolve();
  void lifecycle.update(4);
  reject();
  await first;
  assert.deepEqual(writes, [1, null]);
  assert.equal(failures, 1);
});

test('failed clear does not spin and retries before a subsequent publish', async () => {
  const writes: DiscordStudioPresence[] = [];
  let firstClear = true;
  const lifecycle = new DiscordStudioPresenceController(async value => {
    writes.push(value);
    if (value === null && firstClear) {
      firstClear = false;
      throw new Error('native failure');
    }
  }, () => {});
  await lifecycle.update(2);
  await lifecycle.update(null);
  assert.deepEqual(writes, [2, null]);
  await lifecycle.update(3);
  assert.deepEqual(writes, [2, null, null, 3]);
});
