import { hasValidStudioGraph } from './collabGraphMerge';
import { readProjectManifest } from '../engine/manifestImport';
import type { DawHistorySnapshot } from './commandHistory';
import { validateSnapshotDelta } from './collabProtocol';

/** Joining is a separate draft, never an in-place replacement of a saved song. */
export interface StudioDraftContext {
  bootReady: boolean;
  currentBundleDir: string | null;
  scratchBundleDir: string | null;
  restartRevision: string | null;
  projectNamedByUser: boolean;
  hasUnsavedChanges: boolean;
  canUndo: boolean;
  canRedo: boolean;
  isPlaying: boolean;
  isRecording: boolean;
  savingProject: boolean;
}

export function studioJoinBlocker(s: StudioDraftContext, historyTransaction = false): string | null {
  if (!s.bootReady) return 'Wait for MONOLITH to finish starting.';
  if (s.isRecording || s.savingProject || historyTransaction) return 'Finish the current edit, recording, or save first.';
  if (s.currentBundleDir || s.scratchBundleDir || s.restartRevision || s.projectNamedByUser ||
      s.hasUnsavedChanges || s.canUndo || s.canRedo || s.isPlaying) {
    return 'Your current project stayed open. Save it, then open an empty workspace before joining.';
  }
  return null;
}

const MAX_ENCODED_BYTES = 512 * 1024;
const opaqueKeys = new Set([
  'wavPath', 'peakCachePath', 'wavRelativePath', 'externalPath', 'filePath',
  'logicProjectData', 'logicSource', 'stateChunkB64', 'externalUid',
  'takeFolder', 'trimmedAudio', '__proto__', 'constructor', 'prototype',
]);

function noLocalPayload(value: unknown, depth = 0): boolean {
  if (depth > 18) return false;
  if (value === null || value === undefined || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.length <= 64 * 1024;
  if (Array.isArray(value)) return value.length <= 8192 && value.every(item => noLocalPayload(item, depth + 1));
  if (typeof value !== 'object') return false;
  const fields = Object.entries(value);
  return fields.length <= 256 && fields.every(([key, child]) =>
    (!opaqueKeys.has(key) || child === '' || child == null) && noLocalPayload(child, depth + 1));
}

/** The first transport supports document edits without external assets. A
 * standalone media exchange must explicitly materialize verified managed
 * assets in the receiving project's workspace before they are playable. */
export function inspectPortableStudioDraft(input: unknown): DawHistorySnapshot | null {
  try {
    if (!noLocalPayload(input)) return null;
    const encoded = JSON.stringify(input);
    if (!encoded || new TextEncoder().encode(encoded).length > MAX_ENCODED_BYTES) return null;
    const delta = validateSnapshotDelta(input);
    if (!delta?.projectTitle?.trim() || delta.bpm == null || delta.timeSigDen == null ||
        delta.timeSigNum == null || delta.totalBars == null || delta.keyRoot == null ||
        delta.keyScale == null || delta.loopEnabled == null || delta.loopStartBeat == null ||
        delta.loopEndBeat == null || !delta.tracks || !delta.regions ||
        !delta.sourceBeats || delta.sourceBeats.length || !delta.referenceTrack) return null;
    const s = delta as DawHistorySnapshot;
    const reference = s.referenceTrack;
    if (reference.loaded !== false || reference.activeB !== false || reference.filePath !== '') return null;
    const ids = new Set(s.tracks.map(t => t?.id));
    if (ids.size !== s.tracks.length || s.tracks.some(t =>
      !t || !['audio', 'midi', 'aux', 'vca', 'master'].includes(t.kind) ||
      t.id.length > 64 || !Array.isArray(t.inserts) || t.inserts.length > 64 ||
      t.inserts.some(p => !p || p.kind === 'external') ||
      t.inputSource !== 'None' || t.recordArm || t.inputMonitor)) return null;
    if (new Set(s.regions.map(r => r?.id)).size !== s.regions.length || s.regions.some(r =>
      !r || r.kind !== 'midi' || !ids.has(r.trackId) || r.id.length > 64 ||
      r.startBeat < 0 || r.startBeat > 16384 || r.durationBeats <= 0 || r.durationBeats > 16384 ||
      (r.midiNotes && (!Array.isArray(r.midiNotes) || r.midiNotes.some(n =>
        !n || !Number.isInteger(n.pitch) || n.pitch < 0 || n.pitch > 127 ||
        n.startBeat < 0 || n.startBeat > 16384 || n.durationBeats <= 0 || n.durationBeats > 16384))))) return null;
    readProjectManifest(JSON.stringify({
      format: 'monolith.project.bundle', schemaVersion: 1, session: { ...s, title: s.projectTitle },
      tracks: s.tracks, regions: s.regions, sourceBeats: s.sourceBeats, referenceTrack: reference,
    }));
    if (!hasValidStudioGraph(s)) return null;
    return JSON.parse(JSON.stringify(s)) as DawHistorySnapshot;
  } catch {
    return null;
  }
}

/** Local hardware preferences are neither uploaded nor supplied by peers. */
export function makePortableStudioDraft(s: DawHistorySnapshot): DawHistorySnapshot | null {
  return inspectPortableStudioDraft({
    ...s,
    tracks: s.tracks.map(t => ({ ...t, inputSource: 'None', recordArm: false, inputMonitor: false })),
  });
}
