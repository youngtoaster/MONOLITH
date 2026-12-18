import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  STUDIO_WAV_MAX_BYTES, inspectSharedWavDescriptor, matchesCanonicalSharedWavHeader,
  verifyAndCopySharedWavBytes, inspectSharedWavDraft, makeSharedWavDraft,
  SharedWavReceiptMap, expectedSharedWavRelativePath, type SharedWavDescriptor,
} from './studioSharedWav';
import type { TimelineRegion, Track } from '../types/daw';
import type { DawHistorySnapshot } from './commandHistory';

function fixture(sampleRate = 48000, frameCount = 2) {
  const b = new Uint8Array(44 + frameCount * 6);
  const v = new DataView(b.buffer);
  const put = (at: number, tag: string) => [...tag].forEach((c, i) => v.setUint8(at+i, c.charCodeAt(0)));
  put(0,'RIFF'); v.setUint32(4,b.length-8,true); put(8,'WAVE'); put(12,'fmt '); v.setUint32(16,16,true);
  v.setUint16(20,1,true); v.setUint16(22,2,true); v.setUint32(24,sampleRate,true);
  v.setUint32(28,sampleRate*6,true); v.setUint16(32,6,true); v.setUint16(34,24,true);
  put(36,'data'); v.setUint32(40,frameCount*6,true);
  b[44] = 45;
  const sha256 = createHash('sha256').update(b).digest('hex');
  const d: SharedWavDescriptor = { assetId:'sha256:'+sha256, regionId:'a-clip',trackId:'a-track',
    sha256,byteLength:b.length, frameCount,sampleRate,channels:2,bitsPerSample:24 };
  return { b,d };
}
function track(id: string, kind: Track['kind']): Track {
  return {id,kind,name:id,index:kind === 'midi' ? 0 : 1,inputSource:'None',recordArm:false,inputMonitor:false,
    outputBusId:'master',inserts:[],sends:[],automationLanes:[],color:'#8b5cf6'} as unknown as Track;
}
function region(id: string, trackId: string, kind: TimelineRegion['kind']): TimelineRegion {
  return { id,trackId,kind,name:id,startBeat:2,durationBeats:3,offsetBeats:0,clipGainDb:-2,
    fadeInBeats:1,fadeInCurve:0,fadeOutBeats:0.5,fadeOutCurve:0.1,crossfadeOutBeats:0,
    color:'#8b5cf6',muted:false };
}
const clip = { ...region('a-clip','a-track','audio'), wavPath:'audio/private-original.wav',
  peakCachePath:'peaks/private-original.peak', fadeInMode:'sCurve' as const, fadeInRate:0.75, fadeInPitch:-2 };
const snapshot: DawHistorySnapshot = { projectTitle:'Studio', bpm:120,timeSigNum:4,timeSigDen:4,
  keyRoot:'C',keyScale:'Major',totalBars:16,loopEnabled:false,loopStartBeat:0,loopEndBeat:16,
  tracks:[track('m-track','midi'),track('a-track','audio')],
  regions:[clip,region('m-clip','m-track','midi')], sourceBeats:[],
  referenceTrack:{ loaded:false,activeB:false,name:'',filePath:'',integratedLufs:0,mixIntegratedLufs:0,
    autoLoudnessMatch:false,gainOffsetDb:0 } };

test('descriptor requires canonical IDs, exact integer size/frame arithmetic and 44.1/48/96 stereo PCM24', () => {
  for (const rate of [44100,48000,96000]) {
    const { b,d } = fixture(rate);
    assert.deepEqual(inspectSharedWavDescriptor(d),d);
    assert.equal(matchesCanonicalSharedWavHeader(b,d),true);
  }
  const {d} = fixture();
  for (const mutation of [{sha256:d.sha256+'\n',assetId:d.assetId+'\n'}, {assetId:'else'},
    {sha256:d.sha256.toUpperCase()}, {trackId:'../a'}, {trackId:'abc\n'}, {byteLength:d.byteLength+1},
    {frameCount:0}, {frameCount:0.5}, {frameCount:2**53}, {sampleRate:88000}, {channels:1}, {bitsPerSample:16},
    {byteLength:STUDIO_WAV_MAX_BYTES+1,frameCount:(STUDIO_WAV_MAX_BYTES+1-44)/6}, {wavPath:'private'}]) {
    assert.equal(inspectSharedWavDescriptor({...d,...mutation}),null);
  }
  assert.equal(expectedSharedWavRelativePath(d.sha256+'\n'),null);
});

test('strict byte proof rejects truncation, altered fmt/data headers and same-length different content', async () => {
  const {b,d} = fixture();
  const good = await verifyAndCopySharedWavBytes(b,d);
  assert.ok(good); assert.notEqual(good.buffer,b.buffer); assert.deepEqual(good,b);
  for (const headerOffset of [0,4,8,12,16,20,22,24,28,32,34,36,40]) {
    const invalid = Uint8Array.from(b); invalid[headerOffset] ^= 1;
    assert.equal(matchesCanonicalSharedWavHeader(invalid,d),false);
  }
  const changed = Uint8Array.from(b); changed[45] ^= 1;
  assert.equal(matchesCanonicalSharedWavHeader(changed,d),true);
  assert.equal(await verifyAndCopySharedWavBytes(changed,d),null);
  assert.equal(await verifyAndCopySharedWavBytes(b.subarray(0,b.length-1),d),null);
  assert.equal(await verifyAndCopySharedWavBytes(b,{...d,sampleRate:96000}),null);
  b[44] ^= 1; assert.notEqual(good[44],b[44]);
});

test('portable sidecar preserves clip placement and fades without native paths or device labels', () => {
  const {d} = fixture();
  const source={...snapshot,tracks:[snapshot.tracks[0],{...snapshot.tracks[1],inputSource:'Private microphone'}]};
  const wire=makeSharedWavDraft(source,d);
  assert.ok(wire); assert.equal(wire.audio.regionIndex,0); assert.equal(wire.audio.clip.fadeInPitch,-2);
  assert.equal(wire.audio.clip.id,clip.id); assert.equal(wire.snapshot.regions.length,1);
  assert.doesNotMatch(JSON.stringify(wire),/private-original|Private microphone|wavPath|peakCachePath/);
  assert.deepEqual(inspectSharedWavDraft(wire),wire);
  assert.equal(source.regions[0].wavPath, 'audio/private-original.wav');
});

test('reject wrong track/clip identity, duplicate clip placement, unknown fields and unsafe local source variants', () => {
  const {d} = fixture();
  const w=makeSharedWavDraft(snapshot,d)!;
  assert.equal(makeSharedWavDraft(snapshot,{...d,trackId:'m-track'}),null);
  assert.equal(inspectSharedWavDraft({...w,audio:{...w.audio,clip:{...w.audio.clip,wavPath:'audio/foreign.wav'}}}),null);
  assert.equal(inspectSharedWavDraft({...w,audio:{...w.audio,regionIndex:99}}),null);
  assert.equal(inspectSharedWavDraft({...w,audio:{...w.audio,clip:{...w.audio.clip,id:'wrong'}}}),null);
  assert.equal(inspectSharedWavDraft({...w,snapshot:{...w.snapshot,
    regions:[{...w.snapshot.regions[0],id:'a-clip'}]}}),null);
  assert.equal(makeSharedWavDraft({...snapshot,regions:[...snapshot.regions,{...clip,id:'second'}]},d),null);
  assert.equal(makeSharedWavDraft({...snapshot,regions:[{...clip,activeGates:[[0,1]]}]},d),null);
});

test('materialization waits for a matching native receipt and installs only its locally derived file', () => {
  const {d} = fixture();
  const wire=makeSharedWavDraft(snapshot,d)!;
  const {assetId,regionId,trackId,...format}=d;
  assert.ok(assetId&&regionId&&trackId);
  const receipt= {...format,wavRelativePath:expectedSharedWavRelativePath(d.sha256)!};
  const receipts=new SharedWavReceiptMap();
  assert.equal(receipts.materialize(wire),null);
  assert.equal(receipts.acceptNativeReceipt(d,{...receipt,wavRelativePath:'audio/../a.wav'}),false);
  assert.equal(receipts.acceptNativeReceipt(d,{...receipt,sampleRate:96000}),false);
  assert.equal(receipts.acceptNativeReceipt(d,{...receipt,peakCachePath:'peaks/foreign'}),false);
  assert.equal(receipts.acceptNativeReceipt(d,receipt),true);
  receipt.wavRelativePath='audio/changed-after-accept.wav';
  const local=receipts.materialize(wire);
  assert.ok(local);
  assert.equal(local.regions[0].wavPath,expectedSharedWavRelativePath(d.sha256));
  assert.equal(local.regions[0].sourceDurationSeconds,d.frameCount/d.sampleRate);
  assert.equal(local.regions[0].fadeInMode,'sCurve');
  assert.equal(local.regions[1].id,'m-clip');
  assert.equal(receipts.materialize({...wire,audio:{...wire.audio,descriptor:{...d,sampleRate:96000}}}),null);
  receipts.clear();
  assert.equal(receipts.materialize(wire),null);
});
