import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LanCompanionLink, type ApprovedLanChannel, type CompanionState } from './lanCompanionLink';
import type { LanCommandMessage, LanSessionMessage } from '../utils/lanSessionProtocol';

function fixture(sessionId = 'session-a', revision = 1, bpm = 120): LanSessionMessage {
  return {
    version: 1, type: 'session', sessionId, revision,
    session: {
      title: 'Session', bpm, timeSigNum: 4, timeSigDen: 4, totalBars: 8, playing: false,
      selectedTrackId: 't1', tracks: [{id: 't1', name: 'Track', kind: 'audio',
        color: '#697588', mute: false, solo: false, faderDb: 0}], regions: [],
      writable: true, truncated: false, capabilities: ['set-tempo', 'set-track-volume'],
    },
  };
}

function setup(timeout = 100) {
  const states: CompanionState[] = [];
  const sent: LanCommandMessage[] = [];
  let closed = 0;
  const channel: ApprovedLanChannel = {
    send: async (cmd) => { sent.push(cmd); },
    disconnect: async () => { closed += 1; },
  };
  let count = 0;
  const link = new LanCompanionLink((s) => states.push(s), () => 'cmd' + (++count), timeout);
  return { link, states, sent, channel, closed: () => closed };
}
const tempo = (n: number) => ({kind: 'set-tempo' as const, bpm: n});

test('cannot issue companion edits before an approved channel and a validated snapshot', async () => {
  const {link, channel, states, sent} = setup();
  assert.equal(await link.submit({sessionId:'session-a', revision:1, command:tempo(128)}), 'rejected');
  assert.equal(link.attachApproved(channel), true);
  assert.equal(states.at(-1)?.status, 'pairing');
  link.accept(channel, {...fixture(), filePath: '/Windows/secret.monolith'});
  assert.equal(states.at(-1)?.status, 'error');
  assert.equal(states.at(-1)?.snapshot, null);
  assert.equal(link.attachApproved(channel), false);
  assert.deepEqual(sent, []);
});

test('renders only confirmed state and waits for matching acknowledgement plus fresh revision', async () => {
  const {link, channel, states, sent} = setup();
  link.attachApproved(channel);
  link.accept(channel, fixture());
  const pending = link.submit({sessionId:'session-a', revision:1, command:tempo(128)});
  assert.equal(await link.submit({sessionId:'session-a', revision:1, command:tempo(129)}), 'rejected');
  assert.equal(sent.length, 1);
  assert.equal(states.at(-1)?.snapshot?.session.bpm, 120);
  link.accept(channel, {version:1,type:'result',sessionId:'session-a',revision:2,commandId:'wrong',status:'applied'});
  link.accept(channel, {version:1,type:'result',sessionId:'session-a',revision:2,commandId:sent[0].commandId,status:'applied'});
  link.accept(channel, fixture('session-a', 2, 128));
  assert.equal(await pending, 'applied');
  assert.equal(states.at(-1)?.snapshot?.session.bpm, 128);
  link.accept(channel, fixture('session-a', 1, 120));
  assert.equal(states.at(-1)?.snapshot?.session.bpm, 128);
  assert.equal(await link.submit({sessionId:'session-a', revision:1, command:tempo(130)}), 'stale');
  link.disconnect();
});

test('disconnect, timeout, and project change drop data rather than replaying through a later pairing', async () => {
  const {link, channel, states, sent, closed} = setup(10);
  link.attachApproved(channel);
  link.accept(channel, fixture());
  assert.equal(await link.submit({sessionId:'session-a', revision:1, command:tempo(128)}), 'rejected');
  assert.equal(states.at(-1)?.snapshot, null);
  await Promise.resolve();
  assert.equal(closed(), 1);
  const channel2: ApprovedLanChannel = {send: async () => {}, disconnect: async () => {}};
  link.attachApproved(channel2);
  link.accept(channel, fixture('session-a', 99, 190));
  assert.equal(states.at(-1)?.snapshot, null);
  link.accept(channel2, fixture('session-b'));
  link.accept(channel2, fixture('unauthorized-new-song'));
  assert.equal(states.at(-1)?.status, 'error');
  assert.equal(states.at(-1)?.snapshot, null);
  assert.equal(sent.length, 1);
});

test('read-only, unknown channels, and invalid values never enter the wire', async () => {
  const {link, channel, sent} = setup();
  link.attachApproved(channel);
  const readonly = fixture();
  readonly.session.writable = false;
  link.accept(channel, readonly);
  assert.equal(await link.submit({sessionId:'session-a', revision:1, command:tempo(120)}), 'rejected');
  link.accept(channel, fixture('session-a', 2));
  assert.equal(await link.submit({sessionId:'session-a', revision:2, command:{kind:'set-track-volume', trackId:'t2', db:1}}), 'rejected');
  assert.equal(await link.submit({sessionId:'session-a', revision:2, command:tempo(999)}), 'rejected');
  assert.deepEqual(sent, []);
  link.disconnect();
});
