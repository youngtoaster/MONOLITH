import test from 'node:test';
import assert from 'node:assert/strict';
import { DiscordSocialStudioController, type DiscordSocialStudioDriver, type DiscordSocialStudioView } from './discordSocialStudio';

const ticket = 'dj1.' + 'A'.repeat(32);
const partyId = 'mp1.' + 'b'.repeat(32);
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  let now = 1_000_000;
  const calls: unknown[] = [];
  const views: DiscordSocialStudioView[] = [];
  const invites: string[] = [];
  let status = 'ready';
  let received: unknown = null;
  let ack: unknown = 'published';
  const driver: DiscordSocialStudioDriver = {
    async begin() { calls.push('begin'); },
    async poll() { calls.push('poll'); return status; },
    async pollActivity() { calls.push('activity'); return ack; },
    async take() { calls.push('take'); const value = received; received = null; return value; },
    async presence(n) { calls.push(['presence', n]); },
    async publish(data) { calls.push(['share', data]); },
    async clear() { calls.push('clear'); },
    async end() { calls.push('end'); },
  };
  const fixture = new DiscordSocialStudioController(driver, async () => {
    calls.push('mint');
    return { ticket, issuedAt: now, expiresAt: now + 90_000 };
  }, () => { calls.push('revoke'); }, value => { views.push(value); }, value => { invites.push(value); }, () => now, () => partyId);
  return { fixture, calls, views, invites, driver,
    setAck: (s: unknown) => { ack = s; },
    setReady: (s: string) => { status = s; },
    deliver: (value: unknown) => { received = value; },
    advance: (delta: number) => { now += delta; } };
}

test('no SDK call before opt-in; host occupancy contains no identity or invite; only exact callback tickets reach review', async () => {
  const t = setup();
  t.deliver(ticket);
  await t.fixture.setHost({ key: 'private-daw-room-key', occupancy: 2 });
  await t.fixture.poll();
  assert.deepEqual(t.calls, []);
  assert.deepEqual(t.invites, []);
  await t.fixture.setEnabled(true);
  t.setReady('waiting');
  await t.fixture.poll();
  assert.deepEqual(t.calls, ['begin', 'poll']);
  t.setReady('ready');
  t.deliver('https://another.invalid/?ticket=' + ticket);
  await t.fixture.poll();
  assert.deepEqual(t.calls.slice(-3), ['poll', ['presence', 2], 'take']);
  assert.deepEqual(t.invites, []);
  t.deliver(ticket);
  await t.fixture.poll();
  assert.deepEqual(t.invites, [ticket]);
  assert.ok(!JSON.stringify(t.views).includes(ticket));
  assert.ok(!JSON.stringify(t.calls).includes('private-daw-room-key'));
  await t.fixture.setHost(null);
  assert.equal(t.calls.at(-1), 'clear');
});

test('native Join is minted only by explicit eligible host action, then revoked on occupancy change or expiry', async () => {
  const t = setup();
  await t.fixture.setEnabled(true);
  await t.fixture.poll();
  assert.equal(await t.fixture.share(), false);
  await t.fixture.setHost({ key: 'room', occupancy: 5 });
  assert.ok(!t.calls.includes('mint'));
  assert.equal(await t.fixture.share(), true);
  assert.deepEqual(t.calls.at(-1), ['share', { partyId, ticket, occupancy: 5, remainingSeconds: 90 }]);
  assert.equal(t.views.at(-1)?.sharing, false);
  t.setAck('pending');
  await t.fixture.poll();
  assert.equal(t.views.at(-1)?.busy, true);
  t.setAck('published');
  await t.fixture.poll();
  assert.equal(t.views.at(-1)?.sharing, true);
  assert.equal(await t.fixture.share(), false);
  await t.fixture.setHost({ key: 'room', occupancy: 6 });
  assert.deepEqual(t.calls.slice(-2), ['revoke', ['presence', 6]]);
  assert.equal(await t.fixture.share(), false);
  await t.fixture.setHost({ key: 'room', occupancy: 4 });
  assert.equal(await t.fixture.share(), true);
  t.advance(90_001);
  await t.fixture.poll();
  assert.deepEqual(t.calls.slice(-4), ['poll', 'revoke', ['presence', 4], 'take']);
  assert.equal(t.views.at(-1)?.sharing, false);
});

test('runtime shutdown wins a late native publish, revoking the ticket and clearing after the write', async () => {
  const t = setup();
  await t.fixture.setEnabled(true);
  await t.fixture.poll();
  await t.fixture.setHost({ key: 'old', occupancy: 2 });
  const started = deferred();
  const finished = deferred();
  t.driver.publish = async () => {
    t.calls.push('publish-start');
    started.resolve();
    await finished.promise;
    t.calls.push('publish-finish');
  };
  const publish = t.fixture.share();
  await started.promise;
  const off = t.fixture.setEnabled(false);
  finished.resolve();
  assert.equal(await publish, false);
  await off;
  assert.deepEqual(t.calls.slice(-5), ['publish-start','revoke','publish-finish','clear','end']);
  assert.equal(t.views.at(-1)?.status, 'off');
});

test('losing host eligibility in an in-flight SDK write cannot leave Join advertised', async () => {
  const t = setup();
  await t.fixture.setEnabled(true);
  await t.fixture.poll();
  await t.fixture.setHost({ key: 'old', occupancy: 2 });
  const started = deferred();
  const finished = deferred();
  t.driver.publish = async () => { started.resolve(); await finished.promise; t.calls.push('publish-finish'); };
  const publish = t.fixture.share();
  await started.promise;
  const leave = t.fixture.setHost(null);
  finished.resolve();
  assert.equal(await publish, false);
  await leave;
  assert.deepEqual(t.calls.slice(-3), ['revoke','publish-finish','clear']);
});

test('connection failure ends Discord and blocks guest delivery until a new explicit opt-in', async () => {
  const t = setup();
  await t.fixture.setEnabled(true);
  t.setReady('failed');
  t.deliver(ticket);
  await t.fixture.poll();
  assert.deepEqual(t.calls, ['begin','poll','clear','end']);
  assert.equal(t.views.at(-1)?.status, 'failed');
  await t.fixture.poll();
  assert.deepEqual(t.invites, []);
  assert.equal(await t.fixture.share(), false);
});


test('a rejected SDK activity never reads as live and restores generic presence', async () => {
  const t = setup();
  await t.fixture.setEnabled(true);
  await t.fixture.poll();
  await t.fixture.setHost({ key: 'host', occupancy: 3 });
  assert.equal(await t.fixture.share(), true);
  t.setAck('failed');
  await t.fixture.poll();
  assert.equal(t.views.at(-1)?.sharing, false);
  assert.equal(t.views.at(-1)?.inviteFailed, true);
  assert.deepEqual(t.calls.slice(-5), ['poll', 'activity', 'revoke', ['presence', 3], 'take']);
});

test('an unanswered Discord wait terminates and retry still needs an explicit click', async () => {
  const t = setup();
  t.setReady('waiting');
  await t.fixture.setEnabled(true);
  t.advance(89_999);
  await t.fixture.poll();
  assert.equal(t.views.at(-1)?.status, 'waiting');
  t.advance(1);
  await t.fixture.poll();
  assert.equal(t.views.at(-1)?.status, 'failed');
  assert.deepEqual(t.calls.slice(-3), ['poll', 'clear', 'end']);
  t.setReady('ready');
  await t.fixture.poll();
  assert.equal(t.calls.at(-1), 'end');
  await t.fixture.setEnabled(true);
  await t.fixture.poll();
  assert.equal(t.views.at(-1)?.status, 'ready');
});
