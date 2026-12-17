import type { AudioTrimSource, MidiNote, MonoProjectBundle, PluginInstance, TakeFolder, TimelineRegion, Track } from '../types/daw';
import { parseMonoProjectBundle } from '../utils/dawMath';
import { isSessionNotebook } from '../utils/sessionNotebook';

// JSON.parse and format/version checks don't validate nested values. Keep
// compatibility with older optional fields, but never pass object-valued
// labels to React or untyped numbers/points to the mixer and timeline.
const text = (value: unknown): value is string => typeof value === 'string';
const strings = (...values: unknown[]) => values.every(v => v === undefined || text(v));
const numbers = (...values: unknown[]) => values.every(v => v === undefined || Number.isFinite(v));
const record = (value: unknown) => value != null && typeof value === 'object' && !Array.isArray(value);
// Each bar creates one ruler subdivision per beat. A missing or zero
// meter still takes the existing legacy 4/4 path; don't allocate billions.
const meter = (value: unknown) => value == null ||
  (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 256);
const list = <T>(values: T[] | undefined, valid: (item: T) => boolean) =>
  values == null || (Array.isArray(values) && values.every(valid));

function validPlugin(slot: PluginInstance): boolean {
  return !!slot && text(slot.name) && text(slot.kind) &&
    strings(slot.id, slot.vendor, slot.mode, slot.externalUid, slot.externalPath, slot.externalFormat) &&
    record(slot.params) && Object.values(slot.params).every(v => text(v) || typeof v === 'boolean' || Number.isFinite(v)) &&
    (!slot.logicSource || (text(slot.logicSource.Name) && strings(slot.logicSource.Manufacturer, slot.logicSource.Setting))) &&
    list(slot.eqBands, b => !!b && text(b.type) && [b.freq, b.gain, b.q].every(Number.isFinite) &&
      numbers(b.id, b.slope, b.dynamicRange) && strings(b.routing));
}

function validTrack(track: Track): boolean {
  return !!track && text(track.id) && text(track.name) &&
    strings(track.kind, track.inputSource, track.outputBusId, track.color, track.synthPatch, track.automationMode) &&
    (track.groupId == null || text(track.groupId)) &&
    numbers(track.index, track.heightPx, track.trimDb, track.faderDb, track.pan) &&
    Array.isArray(track.sends) && track.sends.every(s => s && text(s.targetBusId) && Number.isFinite(s.levelDb)) &&
    Array.isArray(track.inserts) && track.inserts.every(validPlugin) &&
    Array.isArray(track.automationLanes) && track.automationLanes.every(lane => lane && text(lane.param) &&
      Array.isArray(lane.points) && lane.points.every(p => p && text(p.id) && p.id.length > 0 &&
        Number.isFinite(p.beat) && Number.isFinite(p.value) && p.value >= 0 && p.value <= 1));
}

function validAudio(clip: TimelineRegion | AudioTrimSource): boolean {
  const folder = clip.takeFolder;
  return list(clip.peaks, Number.isFinite) && list(clip.transients, Number.isFinite) &&
    list(clip.activeGates, pair => Array.isArray(pair) && pair.length === 2 && pair.every(Number.isFinite)) &&
    (folder == null || (strings(folder.activeCompName) &&
      Array.isArray(folder.takes) && folder.takes.every(t => t && text(t.id) && text(t.name) &&
        strings(t.wavPath, t.peakCachePath, t.color, t.recordedAt) && numbers(t.sourceLeadBeats) &&
        list(t.peaks, Number.isFinite) && list(t.transients, Number.isFinite)) &&
      Array.isArray(folder.segments) && folder.segments.every(s => s && text(s.takeId) &&
        Number.isFinite(s.startBeat) && Number.isFinite(s.endBeat))));
}

function validNote(note: MidiNote): boolean {
  return !!note && text(note.id) && [note.pitch, note.startBeat, note.durationBeats, note.velocity].every(Number.isFinite) &&
    numbers(note.trimmedHeadBeats, note.trimmedTailBeats);
}

function validRegion(r: TimelineRegion): boolean {
  const trimmed = r?.trimmedAudio;
  return !!r && text(r.id) && text(r.name) && text(r.trackId) &&
    strings(r.kind, r.wavPath, r.peakCachePath, r.color, r.detectedKeyRoot, r.detectedKeyScale, r.fadeInMode, r.fadeOutMode) &&
    Number.isFinite(r.startBeat) && Number.isFinite(r.durationBeats) && Number.isFinite(r.startBeat + r.durationBeats) &&
    numbers(r.offsetBeats, r.clipGainDb, r.fadeInBeats, r.fadeOutBeats, r.fadeInRate, r.fadeOutRate,
      r.fadeInCurve, r.fadeOutCurve, r.fadeInPitch, r.fadeOutPitch, r.crossfadeOutBeats, r.detectedBpm,
      r.keyConfidence, r.sourceDurationSeconds, r.stripSilenceThresholdDb) && validAudio(r) &&
    (trimmed == null || ([trimmed.windowStartBeat, trimmed.durationBeats, trimmed.offsetBeats].every(Number.isFinite) &&
      validAudio(trimmed))) &&
    list(r.midiNotes, validNote) &&
    list(r.trimmedMidiNotes, t => !!t && Number.isInteger(t.index) && validNote(t.note));
}

export function readProjectManifest(raw: string): MonoProjectBundle {
  const parsed = parseMonoProjectBundle(raw);
  if (!parsed.ok) throw new Error(parsed.error);
  const doc = parsed.bundle;
  const { session, referenceTrack: ref, directories } = doc;
  if (!text(session.title) || !session.title.trim() || !text(session.keyRoot) || !text(session.keyScale) ||
      !Number.isFinite(session.bpm) || session.bpm <= 0 || !meter(session.timeSigNum) || !meter(session.timeSigDen) ||
      !numbers(session.playheadBeat, session.loopStartBeat, session.loopEndBeat, session.sampleRate, session.bitDepth) ||
      (session.notebook != null && !isSessionNotebook(session.notebook)) ||
      !doc.tracks.every(validTrack) || !doc.regions.every(validRegion) ||
      (directories != null && (!record(directories) || !list(directories.audio, text) || !list(directories.peaks, text))) ||
      (ref != null && (!record(ref) || !text(ref.name) || !strings(ref.filePath) ||
        !numbers(ref.integratedLufs, ref.mixIntegratedLufs, ref.gainOffsetDb, ref.truePeakDbtp))) ||
      !list(doc.sourceBeats, b => !!b && text(b.id) &&
        strings(b.videoTitle, b.channelName, b.youtubeUrl, b.detectedKeyRoot, b.detectedKeyScale, b.wavRelativePath) &&
        numbers(b.detectedBpm, b.halfTimeBpm, b.doubleTimeBpm, b.durationSeconds, b.confidence, b.keyConfidence) &&
        list(b.peaks, Number.isFinite) && list(b.transients, Number.isFinite))) {
    throw new Error('Invalid MONOLITH manifest. Check the session, tracks and clips, then try again.');
  }
  return doc;
}

export function manifestUsesMedia(doc: MonoProjectBundle): boolean {
  const hasFiles = (takes?: TakeFolder) => takes?.takes.some(t => t.wavPath || t.peakCachePath);
  return !!(doc.directories?.audio?.length || doc.directories?.peaks?.length ||
    doc.referenceTrack?.loaded || doc.sourceBeats?.length ||
    doc.regions.some(r => r.wavPath || r.peakCachePath || hasFiles(r.takeFolder) || hasFiles(r.trimmedAudio?.takeFolder)));
}

// Names are only a conservative check here. The writer, not a path string,
// decides whether a previously opened folder still has the same identity.
export function sameBundlePath(a: string, b: string | null): boolean {
  const normalize = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return !!b && normalize(a) === normalize(b);
}
