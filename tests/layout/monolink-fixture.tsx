import { mountMonoLink } from '../../src/monolink/mount';
import type { GuestPairingAction, MonoLinkAdapter, MonoLinkState, StudioDiscoveryAdapter, StudioDiscoveryState } from '../../src/monolink/contract';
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
const discoveryEvents: string[] = [];
const listenerSet = new Set<() => void>();
let scanResult: 'permission' | 'none' | 'results' = 'permission';
let discoveryState: StudioDiscoveryState = { phase: 'idle', autoReconnect: false, trusted: [] };
function scanUpdate(phase: StudioDiscoveryState) {
  discoveryState = phase;
  listenerSet.forEach(listener => listener());
}
const candidate = () => ({ candidateId: 'hint-1', label: 'MONOLITH Studio B7X', expiresAt: Date.now() + 30000 });
const discovery: StudioDiscoveryAdapter = {
  getState: () => discoveryState,
  subscribe(listener) { listenerSet.add(listener); return () => { listenerSet.delete(listener); }; },
  async search() {
    discoveryEvents.push('search');
    scanUpdate({ ...discoveryState, phase: 'searching' });
    const result = scanResult;
    setTimeout(() => {
      if (discoveryState.phase !== 'searching') return;
      if (result === 'results') scanUpdate({ ...discoveryState, phase: 'results', candidates: [candidate(),
        { ...candidate(), candidateId: 'expired', label: 'MONOLITH Studio OLD', expiresAt: Date.now() - 1 }] });
      else scanUpdate({ ...discoveryState, phase: result });
    }, 150);
  },
  async select(id) {
    discoveryEvents.push('select:' + id);
    scanUpdate({ ...discoveryState, phase: 'confirm', attemptId: 'enrollment-1', code: '238051', expiresAt: Date.now() + 30000 });
    update({ ...seed, companion: live }); // unapproved snapshot must never render
  },
  async approve(id) {
    discoveryEvents.push('approve:' + id);
    if (discoveryState.phase === 'confirm') scanUpdate({ ...discoveryState, phase: 'waiting' });
  },
  async cancel(id) { discoveryEvents.push('cancel:' + id); scanUpdate({ ...discoveryState, phase: 'idle' }); update(seed); },
  async stop() { discoveryEvents.push('stop'); scanUpdate({ ...discoveryState, phase: 'idle' }); update(seed); },
  async setAutoReconnect(enabled) {
    discoveryEvents.push('auto:' + enabled);
    scanUpdate({ ...discoveryState, autoReconnect: enabled });
  },
  async forget(id) {
    discoveryEvents.push('forget:' + id);
    scanUpdate({ ...discoveryState, trusted: [] });
  },
};
Object.assign(window, { discoveryFixture: {
  discoveryEvents, setResult: (result: typeof scanResult) => { scanResult = result; },
  expire: () => {
    if (discoveryState.phase === 'confirm') scanUpdate({ ...discoveryState, expiresAt: Date.now() - 1 });
  },
  approveOnWindows: () => {
    if (discoveryState.phase !== 'waiting') return;
    scanUpdate({ phase: 'idle', autoReconnect: true, trusted: [{deviceId: 'pc1', label: 'MONOLITH Studio B7X'}] });
    update({ pairing: { role: 'guest', phase: 'connected' }, companion: live });
  },
  offline: () => update(seed),
} });
mountMonoLink(document.getElementById('root')!, new URLSearchParams(location.search).has('discovery')
  ? { ...adapter, discovery } : adapter);
