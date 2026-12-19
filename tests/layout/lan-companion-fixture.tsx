// Test-only synthetic Windows adapter. Not shipped in the app build.
import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  LanCompanion, type LanCompanionConnection, type LanCompanionRequest, type LanCompanionSession,
} from '../../src/components/LanCompanion';

const capabilities: LanCompanionSession['capabilities'] = [
  'select-track', 'set-tempo', 'set-track-mute', 'set-track-solo', 'set-track-volume',
];
const initial: LanCompanionSession = {
  title: 'Midnight Session (Windows)', bpm: 100, timeSigNum: 4, timeSigDen: 4,
  totalBars: 16, playing: false, selectedTrackId: 't1', writable: true, truncated: false, capabilities,
  tracks: [
    {id: 't1', name: 'Lead with an exceptionally long track name', kind: 'audio', color: '#6ebed1', mute: false, solo: false, faderDb: -6},
    {id: 't2', name: 'Keys', kind: 'midi', color: '#af78c9', mute: false, solo: false, faderDb: -12},
  ],
  regions: [{id: 'r1', trackId: 't2', name: 'Glass keys', kind: 'midi', startBeat: 4, durationBeats: 16, color: '#af78c9'}],
};

type Result = 'applied' | 'stale' | 'rejected';
const requests: LanCompanionRequest[] = [];
let finish: ((value: Result) => void) | undefined;
let fail: ((reason: Error) => void) | undefined;
let setConnection: ((value: LanCompanionConnection) => void) | undefined;
let pairs = 0;
let disconnects = 0;
const fixture = {
  requests,
  get pairs() { return pairs; },
  get disconnects() { return disconnects; },
  state: (status: 'unavailable' | 'unpaired' | 'pairing' | 'error' | 'reconnecting') => setConnection?.({status}),
  paired: (sessionId: string, revision: number, patch?: Partial<LanCompanionSession>) => {
    setConnection?.({status:'paired', sessionId, revision, peerName: 'Studio PC', session: {...initial,...patch}});
  },
  finish(result: Result) { finish?.(result); finish = undefined; fail = undefined; },
  fail() { fail?.(new Error('controlled test disconnect')); finish = undefined; fail = undefined; },
};
Object.assign(window, {companionFixture: fixture});

function Fixture() {
  const [connection, update] = useState<LanCompanionConnection>({status:'unavailable'});
  setConnection = update;
  return <LanCompanion connection={connection}
    onPair={() => { pairs++; update({status:'pairing'}); }}
    onDisconnect={() => { disconnects++; update({status:'unpaired'}); }}
    onCommand={request => {
      requests.push(request);
      return new Promise<Result>((resolve, reject) => { finish = resolve; fail = reject; });
    }} />;
}
createRoot(document.getElementById('root')!).render(<StrictMode><Fixture /></StrictMode>);
