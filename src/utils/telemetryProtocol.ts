/**
 * Exact byte-for-byte binary telemetry protocol mirroring `src-tauri/src/audio/telemetry.rs`.
 * Decoded via `DataView` directly from Tauri v2 `Channel` (`InvokeResponseBody::Raw`)
 * at 60Hz with zero JSON serialization or per-frame heap allocation when target object is reused.
 */

import type { DecodedTelemetryFrame } from '../types/daw';

export const TELEMETRY_MAGIC = 0x544c4e4d; // "MNLT" little-endian
export const TELEMETRY_VERSION = 2;
export const MAX_TELEMETRY_TRACKS = 32;
export const FFT_BIN_COUNT = 64;
export const GONIOMETER_POINTS = 32;
export const TELEMETRY_FRAME_BYTES =
  80 + MAX_TELEMETRY_TRACKS * 20 + FFT_BIN_COUNT * 4 + GONIOMETER_POINTS * 8 + 16; // 1248 bytes

export function createEmptyTelemetryFrame(): DecodedTelemetryFrame {
  return {
    playheadBeats: 0,
    playheadSeconds: 0,
    isPlaying: false,
    isRecording: false,
    loopEnabled: true,
    monoCheck: false,
    refActiveB: false,
    lowLatency: false,
    isCountingIn: false,
    countInBeatsLeft: 0,
    countInTotalBeats: 0,
    inputPeak: 0,
    recordedSeconds: 0,
    dspCpuPercent: 2.4,
    masterPeakL: -96,
    masterPeakR: -96,
    masterRmsL: -96,
    masterRmsR: -96,
    masterGrDb: 0,
    phaseCorrelation: 1,
    lufsMomentary: -70,
    lufsShortTerm: -70,
    lufsIntegrated: -13.6,
    lraLu: 5.4,
    truePeakDbtp: -1.1,
    trackCount: 0,
    tracks: Array.from({ length: MAX_TELEMETRY_TRACKS }, () => ({
      peakL: -96,
      peakR: -96,
      rmsL: -96,
      rmsR: -96,
      grDb: 0,
    })),
    fftBins: new Float32Array(FFT_BIN_COUNT).fill(-96),
    goniometer: new Float32Array(GONIOMETER_POINTS * 2),
  };
}

/** Encodes a telemetry frame into a pre-allocated 1232-byte `ArrayBuffer` (little-endian). */
export function encodeTelemetryFrame(frame: DecodedTelemetryFrame, buffer: ArrayBuffer): void {
  if (buffer.byteLength < TELEMETRY_FRAME_BYTES) {
    throw new Error(`Telemetry buffer too small: ${buffer.byteLength} < ${TELEMETRY_FRAME_BYTES}`);
  }
  const view = new DataView(buffer);
  let o = 0;
  view.setUint32(o, TELEMETRY_MAGIC, true);
  o += 4;
  view.setUint32(o, TELEMETRY_VERSION, true);
  o += 4;
  view.setFloat64(o, frame.playheadBeats, true);
  o += 8;
  view.setFloat64(o, frame.playheadSeconds, true);
  o += 8;
  const flags =
    (frame.isPlaying ? 1 : 0) |
    (frame.isRecording ? 2 : 0) |
    (frame.loopEnabled ? 4 : 0) |
    (frame.monoCheck ? 8 : 0) |
    (frame.refActiveB ? 16 : 0) |
    (frame.lowLatency ? 32 : 0) |
    (frame.isCountingIn ? 64 : 0);
  view.setUint32(o, flags, true);
  o += 4;
  view.setFloat32(o, frame.dspCpuPercent, true);
  o += 4;
  view.setFloat32(o, frame.masterPeakL, true);
  o += 4;
  view.setFloat32(o, frame.masterPeakR, true);
  o += 4;
  view.setFloat32(o, frame.masterRmsL, true);
  o += 4;
  view.setFloat32(o, frame.masterRmsR, true);
  o += 4;
  view.setFloat32(o, frame.masterGrDb, true);
  o += 4;
  view.setFloat32(o, frame.phaseCorrelation, true);
  o += 4;
  view.setFloat32(o, frame.lufsMomentary, true);
  o += 4;
  view.setFloat32(o, frame.lufsShortTerm, true);
  o += 4;
  view.setFloat32(o, frame.lufsIntegrated, true);
  o += 4;
  view.setFloat32(o, frame.lraLu, true);
  o += 4;
  view.setFloat32(o, frame.truePeakDbtp, true);
  o += 4;
  const count = Math.min(frame.trackCount, MAX_TELEMETRY_TRACKS);
  view.setUint32(o, count, true);
  o += 4;

  for (let i = 0; i < MAX_TELEMETRY_TRACKS; i++) {
    const t = frame.tracks[i];
    view.setFloat32(o, t ? t.peakL : -96, true);
    o += 4;
    view.setFloat32(o, t ? t.peakR : -96, true);
    o += 4;
    view.setFloat32(o, t ? t.rmsL : -96, true);
    o += 4;
    view.setFloat32(o, t ? t.rmsR : -96, true);
    o += 4;
    view.setFloat32(o, t ? t.grDb : 0, true);
    o += 4;
  }

  for (let b = 0; b < FFT_BIN_COUNT; b++) {
    view.setFloat32(o, frame.fftBins[b] ?? -96, true);
    o += 4;
  }

  for (let g = 0; g < GONIOMETER_POINTS * 2; g++) {
    view.setFloat32(o, frame.goniometer[g] ?? 0, true);
    o += 4;
  }

  view.setFloat32(o, frame.countInBeatsLeft ?? 0, true);
  o += 4;
  view.setFloat32(o, frame.countInTotalBeats ?? 0, true);
  o += 4;
  view.setFloat32(o, frame.inputPeak ?? 0, true);
  o += 4;
  view.setFloat32(o, frame.recordedSeconds ?? 0, true);
}

/** Decodes an `ArrayBuffer` (from Tauri binary `Channel`) in-place via `DataView`. */
export function decodeTelemetryFrameInto(
  input: ArrayBuffer | Uint8Array,
  target: DecodedTelemetryFrame,
): boolean {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < TELEMETRY_FRAME_BYTES) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const magic = view.getUint32(0, true);
  const version = view.getUint32(4, true);
  if (magic !== TELEMETRY_MAGIC || version !== TELEMETRY_VERSION) return false;

  let o = 8;
  target.playheadBeats = view.getFloat64(o, true);
  o += 8;
  target.playheadSeconds = view.getFloat64(o, true);
  o += 8;
  const flags = view.getUint32(o, true);
  o += 4;
  target.isPlaying = (flags & 1) !== 0;
  target.isRecording = (flags & 2) !== 0;
  target.loopEnabled = (flags & 4) !== 0;
  target.monoCheck = (flags & 8) !== 0;
  target.refActiveB = (flags & 16) !== 0;
  target.lowLatency = (flags & 32) !== 0;
  target.isCountingIn = (flags & 64) !== 0;

  target.dspCpuPercent = view.getFloat32(o, true);
  o += 4;
  target.masterPeakL = view.getFloat32(o, true);
  o += 4;
  target.masterPeakR = view.getFloat32(o, true);
  o += 4;
  target.masterRmsL = view.getFloat32(o, true);
  o += 4;
  target.masterRmsR = view.getFloat32(o, true);
  o += 4;
  target.masterGrDb = view.getFloat32(o, true);
  o += 4;
  target.phaseCorrelation = view.getFloat32(o, true);
  o += 4;
  target.lufsMomentary = view.getFloat32(o, true);
  o += 4;
  target.lufsShortTerm = view.getFloat32(o, true);
  o += 4;
  target.lufsIntegrated = view.getFloat32(o, true);
  o += 4;
  target.lraLu = view.getFloat32(o, true);
  o += 4;
  target.truePeakDbtp = view.getFloat32(o, true);
  o += 4;
  target.trackCount = Math.min(view.getUint32(o, true), MAX_TELEMETRY_TRACKS);
  o += 4;

  for (let i = 0; i < MAX_TELEMETRY_TRACKS; i++) {
    const slot = target.tracks[i];
    slot.peakL = view.getFloat32(o, true);
    o += 4;
    slot.peakR = view.getFloat32(o, true);
    o += 4;
    slot.rmsL = view.getFloat32(o, true);
    o += 4;
    slot.rmsR = view.getFloat32(o, true);
    o += 4;
    slot.grDb = view.getFloat32(o, true);
    o += 4;
  }

  for (let b = 0; b < FFT_BIN_COUNT; b++) {
    target.fftBins[b] = view.getFloat32(o, true);
    o += 4;
  }

  for (let g = 0; g < GONIOMETER_POINTS * 2; g++) {
    target.goniometer[g] = view.getFloat32(o, true);
    o += 4;
  }

  target.countInBeatsLeft = view.getFloat32(o, true);
  o += 4;
  target.countInTotalBeats = view.getFloat32(o, true);
  o += 4;
  target.inputPeak = view.getFloat32(o, true);
  o += 4;
  target.recordedSeconds = view.getFloat32(o, true);

  return true;
}
