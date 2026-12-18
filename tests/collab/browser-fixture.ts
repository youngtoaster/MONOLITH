import { RealtimeCollabClient } from '../../src/engine/collabClient';
import type { DawHistorySnapshot } from '../../src/utils/commandHistory';
import type { CollabPeer } from '../../src/utils/collabProtocol';

const connections: RTCPeerConnection[] = [];
const NativePeer = window.RTCPeerConnection;
const mode = new URLSearchParams(location.search);
if (mode.has('fallback')) {
  Object.defineProperty(window, 'RTCPeerConnection', { value: undefined });
} else {
  window.RTCPeerConnection = class extends NativePeer {
    constructor(conf?: RTCConfiguration) { super(mode.has("relay") ? { ...conf, iceTransportPolicy: "relay" } : conf); connections.push(this); }
  };
}

let snapshot: DawHistorySnapshot = { projectTitle: 'Blank', bpm: 120, timeSigNum: 4, timeSigDen: 4,
  keyRoot: 'C', keyScale: 'Major', totalBars: 16, loopEnabled: false, loopStartBeat: 0, loopEndBeat: 16,
  notebook: { sections: [], mixes: [] }, tracks: [], regions: [], sourceBeats: [], referenceTrack: {
    loaded: false, activeB: false, name: '', filePath: '', integratedLufs: 0, mixIntegratedLufs: 0,
    gainOffsetDb: 0, autoLoudnessMatch: false,
  } };
let status = 'disconnected';
let error: string | null = null;
let own: string | null = null;
let peers: CollabPeer[] = [];
let updates = 0;
const cursors: Record<string, { x: number; color: string } | null> = {};
const client = new RealtimeCollabClient(new URL(location.origin));
client.bind({
  getLocalSnapshot: () => snapshot,
  onStatusChange: (next, reason) => { status = next; error = reason ?? null; },
  onRoomInit: (room, first) => {
    own = room.peerId;
    peers = room.peers;
    if (first && room.snapshot) snapshot = room.snapshot;
  },
  onPeersChange: next => { peers = next; },
  onCursorMoved: ({ name, color, cursor }) => {
    cursors[name] = cursor === null ? null : { x: cursor.viewportX, color };
  },
  onRemoteStateUpdated: event => { ++updates; snapshot = event.snapshot; },
});
Object.assign(window, { studioProbe: {
  create: (name: string) => client.createSession(name, { ...snapshot, projectTitle: 'Six User Smoke' }),
  join: (code: string, name: string, allowed = true) => client.joinSession(code, name, () => allowed),
  leave: () => client.leaveSession(),
  cursor: (x: number | null) => client.sendCursor(x == null ? null : {
    viewportX: x, viewportY: 0.5, viewArea: 'workspace',
  }, null),
  edit: (delta: Partial<DawHistorySnapshot>) => {
    snapshot = { ...snapshot, ...delta };
    client.broadcastLocalState(snapshot, 'Live edit');
  },
  view: () => ({ status, error, own, peers, snapshot, updates, cursors,
    connectedRtc: connections.filter(pc => pc.connectionState === 'connected').length }),
  debugRtc: async () => Promise.all(connections.map(async p => {
    const report = await p.getStats();
    return { state: p.connectionState, signaling: p.signalingState, ice: p.iceConnectionState,
      local: p.localDescription?.type, remote: p.remoteDescription?.type, candidates: Array.from(report.values())
        .filter(r => r.type.includes('candidate')).map(r => [r.type, r.candidateType, r.protocol, r.state]) };
  })),
  stats: async () => {
    const result: Array<{ type: string; bytes: number }> = [];
    for (const pc of connections.filter(pc => pc.connectionState === 'connected')) {
      const stats = await pc.getStats();
      for (const rep of stats.values()) {
        if (rep.type !== 'transport' || !rep.selectedCandidatePairId) continue;
        const pair = stats.get(rep.selectedCandidatePairId);
        if (!pair) continue;
        const candidate = stats.get(pair.localCandidateId);
        result.push({ type: candidate?.candidateType, bytes: pair.bytesSent ?? 0 });
      }
    }
    return result;
  },
}});
