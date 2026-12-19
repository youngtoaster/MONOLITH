import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyMidiHumanize,
  applyMidiQuantize,
  beatsToBarBeatTick,
  buildMonoProjectBundle,
  calculateTapTempo,
  computeCompTransferDb,
  computeEqCurveGainDb,
  computeLatencyMs,
  computeStripSilenceSegments,
  dbToFaderNorm,
  estimatePeaksBpm,
  faderNormToDb,
  formatDb,
  formatPan,
  generateDeterministicPeaks,
  isPitchInScale,
  normalizeMarqueeBox,
  parseMonoProjectBundle,
  rectsIntersect,
  secondsToTimecode,
  snapBeat,
  snapToStepBeats,
  validateYouTubeUrl,
} from './dawMath';
import { STUDIO_THEMES, getStudioThemeSpec } from './themes';
import {
  TELEMETRY_FRAME_BYTES,
  createEmptyTelemetryFrame,
  decodeTelemetryFrameInto,
  encodeTelemetryFrame,
} from './telemetryProtocol';

test('beatsToBarBeatTick formats 1-indexed bars, beats, and 240 PPQN ticks', () => {
  assert.equal(beatsToBarBeatTick(0, 4), '001.1.000');
  assert.equal(beatsToBarBeatTick(4, 4), '002.1.000');
  assert.equal(beatsToBarBeatTick(5.5, 4), '002.2.120');
  assert.equal(beatsToBarBeatTick(3, 3), '002.1.000');
});

test('secondsToTimecode formats studio timecode accurately', () => {
  assert.equal(secondsToTimecode(0), '00:00:00.000');
  assert.equal(secondsToTimecode(65.432), '00:01:05.432');
  assert.equal(secondsToTimecode(3661.005), '01:01:01.005');
});

test('fader dB <-> normalized taper round-trips cleanly and places 0 dB at 0.78', () => {
  assert.equal(dbToFaderNorm(0), 0.78);
  assert.equal(dbToFaderNorm(-72), 0);
  assert.equal(dbToFaderNorm(6), 1);
  assert.equal(Math.abs(faderNormToDb(dbToFaderNorm(-12)) - -12) <= 0.2, true);
  assert.equal(formatDb(-72), '-∞');
  assert.equal(formatDb(0), '0.0');
  assert.equal(formatDb(2.5), '+2.5');
  assert.equal(formatPan(0), 'C');
  assert.equal(formatPan(-0.5), 'L32');
  assert.equal(formatPan(1), 'R64');
});

test('magnetic snap resolves grid divisions accurately', () => {
  assert.equal(snapBeat(3.7, 'Bar', 4), 4);
  assert.equal(snapBeat(2.3, '1/4', 4), 2);
  assert.equal(snapBeat(2.38, '1/8', 4), 2.5);
  assert.equal(snapBeat(2.14, '1/16', 4), 2.25);
  assert.equal(snapBeat(2.137, 'Off', 4), 2.137);
});

test('calculateTapTempo computes exact BPM from tap timestamps', () => {
  assert.equal(calculateTapTempo([1000]), null);
  // 500ms interval = 120 BPM
  assert.equal(calculateTapTempo([0, 500, 1000, 1500]), 120);
  // 422.5ms interval ~= 142 BPM
  const bpm = calculateTapTempo([0, 422.5, 845, 1267.5]);
  assert.ok(bpm !== null && Math.abs(bpm - 142) < 0.2);
});

test('validateYouTubeUrl accepts valid links and rejects empty/non-YouTube inputs', () => {
  assert.equal(validateYouTubeUrl('').valid, false);
  assert.equal(validateYouTubeUrl('http://youtube.com/watch?v=dQw4w9WgXcQ').valid, false);
  assert.equal(validateYouTubeUrl('https://evil.example/watch?v=dQw4w9WgXcQ').valid, false);

  const watch = validateYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=12s');
  assert.equal(watch.valid, true);
  assert.equal(watch.videoId, 'dQw4w9WgXcQ');
  assert.equal(watch.normalized, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');

  const short = validateYouTubeUrl('https://youtu.be/abc123XYZ_-');
  assert.equal(short.valid, true);
  assert.equal(short.videoId, 'abc123XYZ_-');
});

test('estimatePeaksBpm estimates tempo and half/double-time candidates', () => {
  const { peaks } = generateDeterministicPeaks(256, 42, 'beat');
  // 32 beats at 142 BPM = 13.521s
  const res = estimatePeaksBpm(peaks, (32 * 60) / 142, 142);
  assert.ok(res.detectedBpm >= 60 && res.detectedBpm <= 180);
  assert.equal(res.halfTimeBpm, Math.round((res.detectedBpm / 2) * 10) / 10);
  assert.equal(res.doubleTimeBpm, Math.round(res.detectedBpm * 2 * 10) / 10);
  assert.ok(res.confidence >= 0.5);
});

test('computeStripSilenceSegments separates active vocal phrases from silence', () => {
  const peaks = [
    ...Array(20).fill(0.01),
    ...Array(30).fill(0.75),
    ...Array(25).fill(0.01),
    ...Array(30).fill(0.62),
    ...Array(20).fill(0.01),
  ];
  const segments = computeStripSilenceSegments(peaks, 16, -24, 0.5);
  assert.equal(segments.length, 2);
  assert.ok(segments[0].startBeat > 1.5 && segments[0].endBeat < 7.5);
  assert.ok(segments[1].startBeat > 8.5);
});

test('MIDI quantize, humanize, and scale filtering behave deterministically', () => {
  assert.equal(isPitchInScale(65, 'F', 'Minor'), true); // F
  assert.equal(isPitchInScale(68, 'F', 'Minor'), true); // G# / Ab
  assert.equal(isPitchInScale(69, 'F', 'Minor'), false); // A natural

  const notes = [{ id: 'n1', pitch: 65, startBeat: 0.21, durationBeats: 0.5, velocity: 100 }];
  const quantized = applyMidiQuantize(notes, 0.25, 1);
  assert.equal(quantized[0].startBeat, 0.25);

  const humA = applyMidiHumanize(quantized, 0.04, 10, 99);
  const humB = applyMidiHumanize(quantized, 0.04, 10, 99);
  assert.deepEqual(humA, humB);
});

test('EQ curve and compressor transfer curve math match expected acoustic rules', () => {
  const boost = computeEqCurveGainDb(
    [{ id: 1, enabled: true, type: 'bell', freq: 1000, gain: 6, q: 1, routing: 'Stereo', dynamicEnabled: false, dynamicRange: 0 }],
    1000,
  );
  assert.equal(Math.round(boost * 10) / 10, 6);

  // Mid-only band excluded when inspecting Side curve
  const sideBoost = computeEqCurveGainDb(
    [{ id: 1, enabled: true, type: 'bell', freq: 1000, gain: 6, q: 1, routing: 'Mid', dynamicEnabled: false, dynamicRange: 0 }],
    1000,
    'Side',
  );
  assert.equal(sideBoost, 0);

  // Hard knee 4:1 compressor: -10 dB input over -18 dB threshold -> -16 dB output
  const out = computeCompTransferDb(-10, -18, 4, 0);
  assert.equal(out, -16);
});

test('ASIO yields lower round-trip latency than WASAPI for identical buffer size', () => {
  const asio = computeLatencyMs(48000, 128, 'ASIO');
  const wasapi = computeLatencyMs(48000, 128, 'WASAPI');
  assert.ok(asio.roundTripMs < wasapi.roundTripMs);
  assert.ok(asio.roundTripMs < 10);
});

test('binary telemetry DataView encoder and decoder round-trip 1248-byte frames identically', () => {
  const src = createEmptyTelemetryFrame();
  src.playheadBeats = 12.75;
  src.playheadSeconds = 5.387;
  src.isPlaying = true;
  src.monoCheck = true;
  src.lowLatency = true;
  src.isCountingIn = true;
  src.countInBeatsLeft = 2.5;
  src.countInTotalBeats = 4;
  src.inputPeak = 0.625;
  src.recordedSeconds = 3.25;
  src.dspCpuPercent = 14.5;
  src.masterPeakL = -1.25;
  src.masterPeakR = -1.75;
  src.masterGrDb = -3.5;
  src.phaseCorrelation = 0.875;
  src.lufsIntegrated = -14.0;
  src.truePeakDbtp = -1.0;
  src.trackCount = 4;
  src.tracks[2] = { peakL: -6.5, peakR: -7.0, rmsL: -12.0, rmsR: -12.5, grDb: -2.25 };
  src.fftBins[10] = -18.5;
  src.goniometer[6] = 0.42;
  src.goniometer[7] = -0.31;

  const buf = new ArrayBuffer(TELEMETRY_FRAME_BYTES);
  assert.equal(buf.byteLength, 1248);
  encodeTelemetryFrame(src, buf);

  const dst = createEmptyTelemetryFrame();
  const ok = decodeTelemetryFrameInto(buf, dst);
  assert.equal(ok, true);
  assert.equal(dst.playheadBeats, 12.75);
  assert.equal(dst.isPlaying, true);
  assert.equal(dst.isRecording, false);
  assert.equal(dst.monoCheck, true);
  assert.equal(dst.lowLatency, true);
  assert.equal(dst.isCountingIn, true);
  assert.equal(dst.countInBeatsLeft, 2.5);
  assert.equal(dst.countInTotalBeats, 4);
  assert.ok(Math.abs(dst.inputPeak - 0.625) < 0.001);
  assert.equal(dst.recordedSeconds, 3.25);
  assert.ok(Math.abs(dst.masterGrDb - -3.5) < 0.001);
  assert.ok(Math.abs(dst.tracks[2].peakL - -6.5) < 0.001);
  assert.ok(Math.abs(dst.fftBins[10] - -18.5) < 0.001);
  assert.ok(Math.abs(dst.goniometer[6] - 0.42) < 0.001);

  // Corrupted magic bytes fail cleanly
  new DataView(buf).setUint32(0, 0xdeadbeef, true);
  assert.equal(decodeTelemetryFrameInto(buf, dst), false);
});

test('.mono project bundle build and parse round-trip validates schema', () => {
  const bundle = buildMonoProjectBundle({
    title: 'Midnight Concrete',
    sampleRate: 48000,
    bitDepth: 24,
    bpm: 142,
    timeSigNum: 4,
    timeSigDen: 4,
    keyRoot: 'F',
    keyScale: 'Minor',
    loopEnabled: true,
    loopStartBeat: 0,
    loopEndBeat: 32,
    tracks: [],
    regions: [],
    sourceBeats: [],
    referenceTrack: {
      loaded: false,
      name: '',
      filePath: '',
      integratedLufs: -14,
      mixIntegratedLufs: -14,
      autoLoudnessMatch: true,
      activeB: false,
      gainOffsetDb: 0,
    },
  });
  assert.equal(bundle.bundleName, 'midnight_concrete.mono');
  const parsed = parseMonoProjectBundle(JSON.stringify(bundle));
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.bundle.session.bpm, 142);
  }
  assert.equal(parseMonoProjectBundle('{"format":"bad"}').ok, false);
});

test('marquee bounding box normalization and intersection checks', () => {
  const box = normalizeMarqueeBox(120, 80, 40, 20);
  assert.deepEqual(box, { left: 40, top: 20, right: 120, bottom: 80 });
  assert.equal(rectsIntersect(box, { left: 100, top: 50, right: 160, bottom: 90 }), true);
  assert.equal(rectsIntersect(box, { left: 120, top: 50, right: 160, bottom: 90 }), false);
  assert.equal(rectsIntersect(box, { left: 0, top: 0, right: 30, bottom: 15 }), false);
});

test('snapToStepBeats and studio themes metadata resolve consistently', () => {
  assert.equal(snapToStepBeats('Bar', 3), 3);
  assert.equal(snapToStepBeats('1/2', 4), 2);
  assert.equal(snapToStepBeats('1/4', 4), 1);
  assert.equal(snapToStepBeats('1/8', 4), 0.5);
  assert.equal(snapToStepBeats('1/16', 4), 0.25);
  assert.equal(snapToStepBeats('Off', 4), 0.25);
  assert.equal(new Set(STUDIO_THEMES.map(t => t.id)).size, STUDIO_THEMES.length);
  assert.equal(STUDIO_THEMES[0].id, 'studio-black');
  assert.equal(getStudioThemeSpec('vector').accentPrimary, '#CCFF00');
  assert.equal(getStudioThemeSpec('studio-black').name, 'Studio Black');
  assert.equal(getStudioThemeSpec('cobalt-ice').accentPrimary, '#3B82F6');
});
