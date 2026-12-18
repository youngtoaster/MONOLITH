import test from 'node:test';
import assert from 'node:assert/strict';
import { StudioAudioExchange } from './studioAudioExchange';
import { createStudioWavBridge } from './studioWavBridge';
import type { StudioWavOfferRef, StudioWavRoomBinding } from '../utils/studioSharedWavOffer';
import type { DawHistorySnapshot } from '../utils/commandHistory';
import type { TimelineRegion, Track } from '../types/daw';

class Lane extends EventTarget {
  peer?: Lane;
  readyState = 'open';
  ordered = true;
  maxRetransmits = null;
  maxPacketLifeTime = null;
  bufferedAmount = 0;
  send(data: string | ArrayBuffer) {
    queueMicrotask(() => this.peer?.dispatchEvent(new MessageEvent('message', { data })));
  }
  close() { this.readyState = 'closed'; this.dispatchEvent(new Event('close')); }
  asRtc() { return this as unknown as RTCDataChannel; }
}

const proof = { sha256: 'a'.repeat(64), byteLength: 50, frameCount: 1, sampleRate: 48000, channels: 2, bitsPerSample: 24 } as const;
const track = { id: 'a-track', kind: 'audio', name: 'Audio', index: 0, inputSource: 'None', recordArm: false,
  inputMonitor: false, outputBusId: 'master', inserts: [], sends: [], automationLanes: [], color: '#808080' } as unknown as Track;
const clip = { id: 'a-clip', trackId: 'a-track', kind: 'audio', name: 'Clip', startBeat: 3, durationBeats: 2, offsetBeats: 0,
  clipGainDb: 0, fadeInBeats: 0, fadeOutBeats: 0, fadeInCurve: 0, fadeOutCurve: 0, crossfadeOutBeats: 0,
  wavPath: 'audio/host-only.wav', color: '#808080', muted: false } as const;
const snapshot: DawHistorySnapshot = { projectTitle: 'Studio', bpm: 120, timeSigNum: 4, timeSigDen: 4, keyRoot: 'C',
  keyScale: 'Major', totalBars: 16, loopEnabled: false, loopStartBeat: 0, loopEndBeat: 16, tracks: [track],
  regions: [clip], sourceBeats: [], referenceTrack: { loaded: false, activeB: false, name: '', filePath: '',
    integratedLufs: 0, mixIntegratedLufs: 0, autoLoudnessMatch: false, gainOffsetDb: 0 } };
const room: StudioWavRoomBinding = { roomCode: 'MONO-EXAMPLE', roomEpoch: 'abcd'.repeat(8),
  revision: 1, localPeerId: 'host', peerIds: ['host','guest'] };
const local = { dir: 'local', receipt: 'bound', stillCurrent: () => true };
const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('test adapter preserves consent, exact offer identity, and native commit before placement and sender completion', async () => {
  const left = new Lane(), right = new Lane();
  left.peer = right; right.peer = left;
  let announced: StudioWavOfferRef | undefined;
  const placed: TimelineRegion[] = [];
  const writes: number[] = [];
  const states: string[] = [];
  let receiverOpens = 0;
  const bridgeHost: ReturnType<typeof createStudioWavBridge> = {
    async prepareSource() { return { proof, source: {
      async read(_, length) { return new Uint8Array(length).fill(9); },
      close() { states.push('host-retired'); },
    } }; },
    async reserveSink() { throw Error('wrong direction'); },
  };
  const bridgeGuest: ReturnType<typeof createStudioWavBridge> = {
    async prepareSource() { throw Error('wrong direction'); },
    async reserveSink() {
      return { async write(_, bytes) { writes.push(bytes.length); },
        async finish() { states.push('native-verified'); return { ...proof, wavRelativePath: `audio/studio-${proof.sha256}.wav` }; },
        abort() { states.push('guest-retired'); } };
    },
  };
  const host = new StudioAudioExchange({
    bridge: bridgeHost,
    sendOffer(peerId, offerId, draft) {
      assert.equal(peerId, 'guest');
      assert.doesNotMatch(JSON.stringify(draft), /host-only|wavPath/);
      announced = { roomCode: room.roomCode, roomEpoch: room.roomEpoch, revision: 1, peerId: 'host', offerId };
      return guest.receiveOffer('host', { ref: announced, expiresAt: Date.now() + 2000, draft });
    },
    sendAnswer() { return false; },
    async openReceivingDraft() { throw Error('wrong direction'); },
    onPlayableRegion() { throw Error('wrong direction'); },
    onState(_, progress) { if (progress?.phase === 'ready') states.push('sender-ready'); },
  });
  const guest = new StudioAudioExchange({
    bridge: bridgeGuest, sendOffer() { return false; },
    sendAnswer(ref, decision) {
      queueMicrotask(() => void host.receiveAnswer('guest', ref, decision));
      return true;
    },
    async openReceivingDraft() { ++receiverOpens; return local; },
    onPlayableRegion(region) { placed.push(region); states.push('placed'); return true; },
    onState() {},
  });
  host.update(room);
  guest.update({ ...room, localPeerId: 'guest' });
  const unhost = host.attach({ peerId: 'guest', channel: left.asRtc(), maxMessageSize: () => 16384 });
  const unguest = guest.attach({ peerId: 'host', channel: right.asRtc(), maxMessageSize: () => 16384 });
  try {
    assert.ok(await host.offer('guest', local, snapshot, clip.id));
    assert.ok(announced);
    await settle(10);
    assert.equal(receiverOpens, 0);
    assert.deepEqual(writes, []);
    assert.equal(guest.decide({ ...announced, offerId: 'f'.repeat(32) }, 'accept'), false);
    assert.equal(guest.decide(announced, 'accept'), true);
    for (let i=0; i<50 && !states.includes('sender-ready'); i++) await settle(10);
    assert.equal(receiverOpens, 1);
    assert.deepEqual(writes, [50]);
    assert.equal(placed[0]?.wavPath, `audio/studio-${proof.sha256}.wav`);
    assert.equal(placed[0]?.startBeat, 3);
    assert.ok(states.indexOf('native-verified') < states.indexOf('placed'));
    assert.ok(states.indexOf('placed') < states.indexOf('sender-ready'));
    assert.equal(guest.decide(announced, 'accept'), false);
  } finally { unhost(); unguest(); host.update(null); guest.update(null); }
});
