import type { TimelineRegion } from '../types/daw';
import type { DawHistorySnapshot } from './commandHistory';
import { inspectPortableStudioDraft, makePortableStudioDraft } from './studioSessionDraft';

export const STUDIO_WAV_MAX_BYTES = 32 * 1024 * 1024;
const HEADER_BYTES = 44;
const FRAME_BYTES = 6; // canonical interleaved stereo PCM24
const rates = new Set([44100, 48000, 96000]);
const isCanonicalHash = (s: unknown): s is string => typeof s === 'string' && s.length === 64 && !/[^0-9a-f]/.test(s);
const invalidIdChar = /[^A-Za-z0-9_-]/;

type WavFormat = {
  sha256: string;
  byteLength: number;
  frameCount: number;
  sampleRate: number;
  channels: 2;
  bitsPerSample: 24;
};
export interface SharedWavDescriptor extends WavFormat {
  assetId: string;
  regionId: string;
  trackId: string;
}
export interface NativeSharedWavReceipt extends WavFormat {
  wavRelativePath: string;
}
type ClipOnWire = Pick<TimelineRegion,
  'id' | 'trackId' | 'name' | 'startBeat' | 'durationBeats' | 'offsetBeats' | 'clipGainDb' |
  'fadeInBeats' | 'fadeOutBeats' | 'fadeInCurve' | 'fadeOutCurve' | 'crossfadeOutBeats' | 'color' |
  'muted' | 'fadeInMode' | 'fadeOutMode' | 'fadeInRate' | 'fadeOutRate' | 'fadeInPitch' | 'fadeOutPitch'
>;
export interface SharedWavDraft {
  snapshot: DawHistorySnapshot;
  audio: { descriptor: SharedWavDescriptor; clip: ClipOnWire; regionIndex: number };
}

const formatKeys = ['sha256', 'byteLength', 'frameCount', 'sampleRate', 'channels', 'bitsPerSample'];
const descriptorKeys = [...formatKeys, 'assetId', 'regionId', 'trackId'];
const requiredClipKeys = ['id', 'trackId', 'name', 'startBeat', 'durationBeats', 'offsetBeats', 'clipGainDb',
  'fadeInBeats', 'fadeOutBeats', 'fadeInCurve', 'fadeOutCurve', 'crossfadeOutBeats', 'color', 'muted'];
const optionalClipKeys = ['fadeInMode', 'fadeOutMode', 'fadeInRate', 'fadeOutRate', 'fadeInPitch', 'fadeOutPitch'];
const own = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);

function exactObject(value: unknown, required: readonly string[], optional: readonly string[] = []):
Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return null;
  const keys = Object.keys(value);
  return required.every(key => own(value, key)) &&
    keys.every(key => required.includes(key) || optional.includes(key)) ? value as Record<string, unknown> : null;
}
const identifier = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 64 && !invalidIdChar.test(v);
const numberIn = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && min <= v && v <= max;

function isFormat(value: Record<string, unknown>): value is Record<string, unknown> & WavFormat {
  return isCanonicalHash(value.sha256) &&
    typeof value.frameCount === 'number' && Number.isSafeInteger(value.frameCount) && value.frameCount > 0 &&
    typeof value.byteLength === 'number' && Number.isSafeInteger(value.byteLength) &&
    value.byteLength > HEADER_BYTES && value.byteLength <= STUDIO_WAV_MAX_BYTES &&
    value.byteLength === HEADER_BYTES + value.frameCount * FRAME_BYTES &&
    typeof value.sampleRate === 'number' && rates.has(value.sampleRate) &&
    value.channels === 2 && value.bitsPerSample === 24;
}

export function inspectSharedWavDescriptor(value: unknown): SharedWavDescriptor | null {
  const v = exactObject(value, descriptorKeys);
  if (!v || !isFormat(v) || v.assetId !== `sha256:${v.sha256}` ||
      !identifier(v.regionId) || !identifier(v.trackId)) return null;
  return { assetId: v.assetId, regionId: v.regionId, trackId: v.trackId, sha256: v.sha256,
    byteLength: v.byteLength, frameCount: v.frameCount, sampleRate: v.sampleRate, channels: 2, bitsPerSample: 24 };
}

/** This function checks the canonical byte layout only; callers verifying received
 * bytes must also verify the digest before materializing or making them playable. */
export function matchesCanonicalSharedWavHeader(bytes: Uint8Array, input: unknown): boolean {
  const d = inspectSharedWavDescriptor(input);
  if (!d || bytes.byteLength !== d.byteLength) return false;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number, code: string) => [...code].every((c, i) => v.getUint8(at + i) === c.charCodeAt(0));
  return tag(0, 'RIFF') && v.getUint32(4, true) === d.byteLength - 8 &&
    tag(8, 'WAVE') && tag(12, 'fmt ') && v.getUint32(16, true) === 16 &&
    v.getUint16(20, true) === 1 && v.getUint16(22, true) === d.channels &&
    v.getUint32(24, true) === d.sampleRate && v.getUint32(28, true) === d.sampleRate * FRAME_BYTES &&
    v.getUint16(32, true) === FRAME_BYTES && v.getUint16(34, true) === d.bitsPerSample &&
    tag(36, 'data') && v.getUint32(40, true) === d.frameCount * FRAME_BYTES;
}

/** Creates an owned verified copy; never verify one buffer then write a mutable alias. */
export async function verifyAndCopySharedWavBytes(bytes: Uint8Array, input: unknown): Promise<Uint8Array<ArrayBuffer> | null> {
  const d = inspectSharedWavDescriptor(input);
  if (!d || bytes.byteLength !== d.byteLength) return null;
  const copy = Uint8Array.from(bytes);
  if (!matchesCanonicalSharedWavHeader(copy, d)) return null;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', copy));
  const hex = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
  return hex === d.sha256 ? copy : null;
}

function inspectWireClip(value: unknown, d: SharedWavDescriptor): ClipOnWire | null {
  const c = exactObject(value, requiredClipKeys, optionalClipKeys);
  if (!c || c.id !== d.regionId || c.trackId !== d.trackId ||
      typeof c.name !== 'string' || !c.name.trim() || c.name.length > 120 || /[\u0000-\u001f\u007f]/u.test(c.name) ||
      typeof c.color !== 'string' || c.color.length !== 7 || !/^#[0-9a-fA-F]{6}$/.test(c.color) ||
      typeof c.muted !== 'boolean' || !numberIn(c.startBeat, 0, 16384) ||
      !numberIn(c.durationBeats, Number.MIN_VALUE, 16384) || !numberIn(c.offsetBeats, 0, 16384) ||
      !numberIn(c.clipGainDb, -24, 12) ||
      !numberIn(c.fadeInBeats, 0, c.durationBeats) || !numberIn(c.fadeOutBeats, 0, c.durationBeats) ||
      !numberIn(c.crossfadeOutBeats, 0, c.durationBeats) ||
      !numberIn(c.fadeInCurve, -1, 1) || !numberIn(c.fadeOutCurve, -1, 1) ||
      ['fadeInMode', 'fadeOutMode'].some(k => own(c,k) && !['level','speed','sCurve'].includes(c[k] as string)) ||
      ['fadeInRate', 'fadeOutRate'].some(k => own(c,k) && !numberIn(c[k], 0.125, 8)) ||
      ['fadeInPitch', 'fadeOutPitch'].some(k => own(c,k) && !numberIn(c[k], -48, 48))) return null;
  return { ...c } as unknown as ClipOnWire;
}

/** Wire input is treated as structured untrusted data; neither sidecar field nor
 * its clip can inject a local path. The bare snapshot retains its original strict checks. */
export function inspectSharedWavDraft(input: unknown): SharedWavDraft | null {
  const root = exactObject(input, ['snapshot', 'audio']);
  const audio = root && exactObject(root.audio, ['descriptor', 'clip', 'regionIndex']);
  const d = audio && inspectSharedWavDescriptor(audio.descriptor);
  const snapshot = root && inspectPortableStudioDraft(root.snapshot);
  if (!audio || !d || !snapshot ||
      snapshot.tracks.find(t => t.id === d.trackId)?.kind !== 'audio' ||
      snapshot.regions.some(c => c.id === d.regionId) ||
      typeof audio.regionIndex !== 'number' || !Number.isInteger(audio.regionIndex) ||
      audio.regionIndex < 0 || audio.regionIndex > snapshot.regions.length) return null;
  const clip = inspectWireClip(audio.clip, d);
  return clip ? { snapshot, audio: { descriptor: d, clip, regionIndex: audio.regionIndex } } : null;
}

/** Outbound projection accepts exactly one plain selected audio region with a local
 * file, but does not copy that field (nor peaks/files) into the network snapshot. */
export function makeSharedWavDraft(snapshot: DawHistorySnapshot, input: unknown): SharedWavDraft | null {
  const d = inspectSharedWavDescriptor(input);
  if (!d) return null;
  const regionIndex = snapshot.regions.findIndex(r => r.id === d.regionId);
  const r = snapshot.regions[regionIndex];
  if (!r || r.kind !== 'audio' || typeof r.wavPath !== 'string' || !r.wavPath ||
      r.takeFolder || r.trimmedAudio || r.activeGates?.length || r.sourceBeatId || r.trimmedMidiNotes || r.midiNotes) return null;
  const remaining = makePortableStudioDraft({ ...snapshot, regions: snapshot.regions.filter((_, i) => i !== regionIndex) });
  if (!remaining) return null;
  const clip: Record<string, unknown> = {};
  const fields = r as unknown as Record<string, unknown>;
  for (const k of [...requiredClipKeys, ...optionalClipKeys]) {
    if (fields[k] !== undefined) clip[k] = fields[k];
  }
  return inspectSharedWavDraft({ snapshot: remaining, audio: { descriptor: d, clip, regionIndex } });
}

function sameFormat(a: WavFormat, b: WavFormat): boolean {
  return a.sha256 === b.sha256 && a.byteLength === b.byteLength && a.frameCount === b.frameCount &&
    a.sampleRate === b.sampleRate && a.channels === b.channels && a.bitsPerSample === b.bitsPerSample;
}

export function expectedSharedWavRelativePath(hash: string): string | null {
  return isCanonicalHash(hash) ? `audio/studio-${hash}.wav` : null;
}

/** Construct per session/workspace identity. Only call acceptNativeReceipt with
 * the result of the local native verifier/write in that exact workspace; never
 * deserialize receipts from the network. Clear on leave or workspace switch. */
export class SharedWavReceiptMap {
  private readonly receipts = new Map<string, NativeSharedWavReceipt>();

  acceptNativeReceipt(descriptor: unknown, input: unknown): boolean {
    const d = inspectSharedWavDescriptor(descriptor);
    const r = exactObject(input, [...formatKeys, 'wavRelativePath']);
    if (!d || !r || !isFormat(r) || !sameFormat(d, r) ||
        r.wavRelativePath !== expectedSharedWavRelativePath(d.sha256)) return false;
    this.receipts.set(d.assetId, { sha256: d.sha256, byteLength: d.byteLength, frameCount: d.frameCount,
      sampleRate: d.sampleRate, channels: 2, bitsPerSample: 24, wavRelativePath: r.wavRelativePath as string });
    return true;
  }

  materialize(input: unknown): DawHistorySnapshot | null {
    const wire = inspectSharedWavDraft(input);
    if (!wire) return null;
    const { descriptor: d, regionIndex, clip } = wire.audio;
    const receipt = this.receipts.get(d.assetId);
    if (!receipt || !sameFormat(receipt, d)) return null;
    const r: TimelineRegion = { ...clip, kind: 'audio', wavPath: receipt.wavRelativePath,
      sourceDurationSeconds: d.frameCount / d.sampleRate };
    const regions = [...wire.snapshot.regions];
    regions.splice(regionIndex, 0, r);
    return { ...wire.snapshot, regions };
  }

  clear(): void { this.receipts.clear(); }
}
