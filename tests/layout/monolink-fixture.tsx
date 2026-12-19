import { mountMonoLink } from '../../src/monolink/mount';
import type { GuestPairingAction, MonoLinkAdapter, MonoLinkState } from '../../src/monolink/contract';
import type { LanCompanionConnection, LanCompanionRequest } from '../../src/components/LanCompanion';

type Live = Extract<LanCompanionConnection, {status: 'paired'}>;
const live: Live = {
  status: 'paired', sessionId: 'demo', revision: 1,
  session: {
    title: 'Windows session', bpm: 110, timeSigNum: 4, timeSigDen: 4, totalBars: 4, playing: false,
    selectedTrackId: 't1', writable: true, truncated: false, capabilities: ['set-track-mute'],
    tracks: [{id: 't1', name: 'Vox', kind: 'audio', color: '#44aacc', mute: false, solo: false, faderDb: 0}],
    regions: [{id: 'r1', trackId: 't1', name: 'Vox take', kind: 'audio', startBeat: 0, durationBeats: 4, color: '#44aacc'}],
  },
};
const seed: MonoLinkState = { pairing: { role: 'guest', phase: 'setup' }, companion: { status: 'unpaired' } };
const actions: GuestPairingAction[] = [];
const commands: LanCompanionRequest[] = [];
const subscribers = new Set<() => void>();
let state = seed;
const update = (snapshot: MonoLinkState) => {
  state = snapshot;
  subscribers.forEach(listener => listener());
};
const adapter: MonoLinkAdapter = {
  getState: () => state,
  subscribe: (listener) => { subscribers.add(listener); return () => { subscribers.delete(listener); }; },
  pairingAction: async (action) => {
    actions.push(action);
    if (action.kind === 'join') update({
      pairing: { role: 'guest', phase: 'waiting-approval' },
      companion: live, // Deliberately early: the shell must not display it yet.
    });
    if (action.kind === 'disconnect') update(seed);
    return 'ok';
  },
  submit: async (command) => { commands.push(command); return 'applied'; },
};
Object.assign(window, { monoLinkFixture: {
  code: `ML1|192.168.1.14:4021|${'A'.repeat(43)}|${'B'.repeat(42)}A`,
  approve: () => update({ pairing: { role: 'guest', phase: 'connected' }, companion: live }),
  lose: () => update({ pairing: { role: 'guest', phase: 'error', issue: 'network-loss' }, companion: live }),
  actions, commands,
} });
mountMonoLink(document.getElementById('root')!, adapter);
